/**
 * Pure costing and profitability calculations. No database access, so every
 * rule here can be tested directly (see test/costingService.test.js).
 */

const GRAMS_PER_UNIT = {
  mg: 0.001,
  g: 1,
  gr: 1,
  gram: 1,
  grams: 1,
  kg: 1000,
  kgs: 1000,
  kilo: 1000,
  kilos: 1000,
  kilogram: 1000,
  kilograms: 1000,
  oz: 28.349523125,
  ounce: 28.349523125,
  ounces: 28.349523125,
  lb: 453.59237,
  lbs: 453.59237,
  pound: 453.59237,
  pounds: 453.59237,
};

const num = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const round = (value, places = 2) =>
  value == null || !Number.isFinite(value)
    ? null
    : Math.round(value * 10 ** places) / 10 ** places;

/** Cost of one line per sales unit, grossed up for material lost in processing. */
const lineCost = (line) => {
  const loss = Math.min(Math.max(num(line.lossPercent), 0), 95);
  return (num(line.quantity) * num(line.unitCost)) / (1 - loss / 100);
};

const summariseSheet = (sheet) => {
  const byCategory = {};
  let unitCost = 0;
  for (const line of sheet.lines || []) {
    const cost = lineCost(line);
    byCategory[line.category] = (byCategory[line.category] || 0) + cost;
    unitCost += cost;
  }
  return { unitCost, byCategory };
};

/**
 * Prices that matter for a product, given its unit cost and the share of the
 * selling price lost to fees.
 *   breakEven: price at which contribution is zero
 *   target:    price that leaves `targetMarginPercent` after cost and fees
 */
const pricePoints = (unitCost, sellingPercent, targetMarginPercent) => {
  const s = num(sellingPercent) / 100;
  const t = num(targetMarginPercent) / 100;
  return {
    breakEvenPrice: s < 1 ? unitCost / (1 - s) : null,
    targetPrice: s + t < 1 ? unitCost / (1 - s - t) : null,
  };
};

/** Profit and margin per unit at a given selling price. */
const marginAt = (price, unitCost, sellingPercent) => {
  if (!(price > 0)) return { profit: null, marginPercent: null };
  const profit = price - unitCost - (price * num(sellingPercent)) / 100;
  return { profit, marginPercent: (profit / price) * 100 };
};

/**
 * The cost-sheet version in force on `date`. A sale made before the first
 * version uses that first version, flagged as estimated.
 */
const pickVersion = (versions, date) => {
  if (!versions || versions.length === 0) return null;
  const time = new Date(date).getTime();
  let chosen = null;
  for (const version of versions) {
    if (new Date(version.effectiveFrom).getTime() <= time) chosen = version;
  }
  return chosen
    ? { sheet: chosen, estimated: false }
    : { sheet: versions[0], estimated: true };
};

/**
 * Quantity in sales units. Weight units (kg, g, lb…) are converted with the
 * sales unit's net weight; anything else (pcs, packs, blank) is already units.
 * Returns null when a weight can't be converted.
 */
const toSalesUnits = (quantity, quantityUnit, netWeightGrams) => {
  const unit = String(quantityUnit || "")
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
  const grams = GRAMS_PER_UNIT[unit];
  if (!grams) return num(quantity);
  if (!(num(netWeightGrams) > 0)) return null;
  return (num(quantity) * grams) / num(netWeightGrams);
};

/** Converts to the base currency, or null when no rate is known. */
const toBase = (amount, currency, baseCurrency, fxRates) => {
  const code = String(currency || baseCurrency).toUpperCase();
  if (code === baseCurrency) return amount;
  const rate = num(fxRates?.[code]);
  return rate > 0 ? amount * rate : null;
};

const monthKey = (date) => new Date(date).toISOString().slice(0, 7);

/**
 * @param {object} input
 * @param {Array} input.sales normalised sale lines:
 *   { source, reference, date, productId, productName, quantity, quantityUnit,
 *     revenue, currency, gatewayFee }
 * @param {Map<string, Array>} input.sheetsByProduct cost-sheet versions per
 *   product id, sorted by effectiveFrom ascending
 * @param {Map<string, object>} input.products product documents by id
 */
const buildProfitabilityReport = ({
  sales,
  sheetsByProduct,
  products,
  baseCurrency = "LKR",
  fxRates = {},
}) => {
  const productRows = new Map();
  const monthly = new Map();
  const belowCost = [];
  const missingFx = {};
  const unmatchedNames = new Set();
  let unitMismatchLines = 0;
  let estimatedLines = 0;

  const rowFor = (key, name) => {
    if (!productRows.has(key)) {
      productRows.set(key, {
        productId: key.startsWith("name:") ? null : key,
        productName: name,
        unitsSold: 0,
        revenue: 0,
        unitRevenue: 0, // revenue from lines whose units are known
        costedRevenue: 0,
        uncostedRevenue: 0,
        cogs: 0,
        sellingCosts: 0,
        lossLines: 0,
        estimatedLines: 0,
        lines: 0,
      });
    }
    return productRows.get(key);
  };

  for (const sale of sales) {
    const revenue = toBase(
      num(sale.revenue),
      sale.currency,
      baseCurrency,
      fxRates,
    );
    if (revenue == null) {
      const code = String(sale.currency).toUpperCase();
      missingFx[code] = missingFx[code] || { lines: 0, amount: 0 };
      missingFx[code].lines += 1;
      missingFx[code].amount += num(sale.revenue);
      continue;
    }

    const productId = sale.productId ? String(sale.productId) : null;
    const key = productId || `name:${String(sale.productName || "").trim().toLowerCase()}`;
    if (!productId) unmatchedNames.add(sale.productName || "(unnamed)");
    const row = rowFor(key, sale.productName || "(unnamed)");
    row.revenue += revenue;
    row.lines += 1;

    const month = monthKey(sale.date);
    if (!monthly.has(month)) {
      monthly.set(month, {
        month,
        revenue: 0,
        costedRevenue: 0,
        cogs: 0,
        sellingCosts: 0,
        uncostedRevenue: 0,
      });
    }
    const monthRow = monthly.get(month);
    monthRow.revenue += revenue;

    const picked = productId ? pickVersion(sheetsByProduct.get(productId), sale.date) : null;
    const units = toSalesUnits(
      sale.quantity,
      sale.quantityUnit,
      picked?.sheet?.salesUnit?.netWeightGrams,
    );
    if (units != null && units > 0) {
      row.unitsSold += units;
      row.unitRevenue += revenue;
    }

    const unitCost = picked
      ? toBase(num(picked.sheet.unitCost), picked.sheet.currency, baseCurrency, fxRates)
      : null;

    if (!picked || unitCost == null || units == null || !(units > 0)) {
      if (picked && (units == null || !(units > 0))) unitMismatchLines += 1;
      row.uncostedRevenue += revenue;
      monthRow.uncostedRevenue += revenue;
      continue;
    }

    if (picked.estimated) {
      row.estimatedLines += 1;
      estimatedLines += 1;
    }
    const sellingPercent =
      (sale.gatewayFee ? num(picked.sheet.paymentFeePercent) : 0) +
      num(picked.sheet.otherSellingPercent);
    const cogs = units * unitCost;
    const sellingCosts = (revenue * sellingPercent) / 100;
    const contribution = revenue - cogs - sellingCosts;

    row.costedRevenue += revenue;
    row.cogs += cogs;
    row.sellingCosts += sellingCosts;
    monthRow.costedRevenue += revenue;
    monthRow.cogs += cogs;
    monthRow.sellingCosts += sellingCosts;

    if (contribution < 0) {
      row.lossLines += 1;
      belowCost.push({
        source: sale.source,
        reference: sale.reference,
        date: sale.date,
        productName: row.productName,
        units: round(units, 3),
        unitPrice: round(revenue / units),
        unitCost: round(unitCost),
        breakEvenPrice: round(pricePoints(unitCost, sellingPercent, 0).breakEvenPrice),
        revenue: round(revenue),
        loss: round(-contribution),
      });
    }
  }

  let totals = {
    revenue: 0,
    costedRevenue: 0,
    uncostedRevenue: 0,
    cogs: 0,
    sellingCosts: 0,
    lossLines: 0,
    lines: 0,
  };
  for (const row of productRows.values()) {
    for (const field of Object.keys(totals)) totals[field] += row[field];
  }
  const totalContribution = totals.costedRevenue - totals.cogs - totals.sellingCosts;

  const rows = [...productRows.values()].map((row) => {
    const product = row.productId ? products.get(row.productId) : null;
    const versions = row.productId ? sheetsByProduct.get(row.productId) : null;
    const current = versions?.length ? versions[versions.length - 1] : null;
    const currentUnitCost = current
      ? toBase(num(current.unitCost), current.currency, baseCurrency, fxRates)
      : null;
    // Gateway fees apply to web orders; use the full rate for list-price checks.
    const sellingPercent = current
      ? num(current.paymentFeePercent) + num(current.otherSellingPercent)
      : 0;
    const points =
      currentUnitCost != null
        ? pricePoints(currentUnitCost, sellingPercent, current.targetMarginPercent)
        : { breakEvenPrice: null, targetPrice: null };

    const grossProfit = row.costedRevenue - row.cogs;
    const contribution = grossProfit - row.sellingCosts;
    const contributionMarginPercent =
      row.costedRevenue > 0 ? (contribution / row.costedRevenue) * 100 : null;
    const avgSellingPrice = row.unitsSold > 0 ? row.unitRevenue / row.unitsSold : null;
    const listPrice = product ? num(product.price) : null;
    const discountPercent = product ? num(product.discount) : 0;
    const effectiveListPrice =
      listPrice != null ? listPrice * (1 - discountPercent / 100) : null;
    const targetMarginPercent = current ? num(current.targetMarginPercent) : null;

    let status;
    if (row.costedRevenue === 0) status = "no_cost";
    else if (contribution < 0) status = "loss";
    else if (targetMarginPercent != null && contributionMarginPercent < targetMarginPercent)
      status = "below_target";
    else status = "healthy";

    return {
      productId: row.productId,
      productName: product?.productName || row.productName,
      hasCostSheet: Boolean(current),
      unitsSold: round(row.unitsSold, 3),
      revenue: round(row.revenue),
      revenueShare: totals.revenue > 0 ? round((row.revenue / totals.revenue) * 100, 1) : 0,
      avgSellingPrice: round(avgSellingPrice),
      listPrice: round(listPrice),
      discountPercent,
      effectiveListPrice: round(effectiveListPrice),
      priceRealisationPercent:
        avgSellingPrice != null && effectiveListPrice > 0
          ? round((avgSellingPrice / effectiveListPrice) * 100, 1)
          : null,
      currentUnitCost: round(currentUnitCost),
      salesUnitLabel: current?.salesUnit?.label || null,
      breakEvenPrice: round(points.breakEvenPrice),
      targetPrice: round(points.targetPrice),
      targetMarginPercent,
      listPriceMarginPercent:
        currentUnitCost != null && effectiveListPrice > 0
          ? round(marginAt(effectiveListPrice, currentUnitCost, sellingPercent).marginPercent, 1)
          : null,
      costedRevenue: round(row.costedRevenue),
      uncostedRevenue: round(row.uncostedRevenue),
      cogs: round(row.cogs),
      sellingCosts: round(row.sellingCosts),
      grossProfit: round(grossProfit),
      contribution: round(contribution),
      contributionMarginPercent: round(contributionMarginPercent, 1),
      profitShare:
        totalContribution !== 0 ? round((contribution / totalContribution) * 100, 1) : null,
      lossLines: row.lossLines,
      estimatedLines: row.estimatedLines,
      lines: row.lines,
      status,
    };
  });
  rows.sort((a, b) => (b.contribution ?? -Infinity) - (a.contribution ?? -Infinity) || b.revenue - a.revenue);

  const warnings = [];
  const noCost = rows.filter((row) => row.status === "no_cost");
  if (noCost.length) {
    warnings.push({
      code: "no_cost_sheet",
      message: `${noCost.length} product(s) sold with no cost sheet; their revenue is left out of margins.`,
      amount: round(noCost.reduce((s, r) => s + r.revenue, 0)),
      items: noCost.map((r) => r.productName),
    });
  }
  if (unmatchedNames.size) {
    warnings.push({
      code: "unmatched_product",
      message: "Invoice lines whose product name doesn't match any product.",
      items: [...unmatchedNames],
    });
  }
  if (unitMismatchLines) {
    warnings.push({
      code: "unit_mismatch",
      message: `${unitMismatchLines} line(s) billed by weight for products whose cost sheet has no net weight per sales unit.`,
    });
  }
  if (estimatedLines) {
    warnings.push({
      code: "estimated_cost",
      message: `${estimatedLines} sale line(s) were made before the product's first cost sheet; today's earliest cost was used.`,
    });
  }
  for (const [code, info] of Object.entries(missingFx)) {
    warnings.push({
      code: "missing_fx",
      currency: code,
      message: `${info.lines} line(s) in ${code} left out: no ${code} → ${baseCurrency} rate set.`,
      amount: round(info.amount),
    });
  }

  belowCost.sort((a, b) => b.loss - a.loss);

  return {
    baseCurrency,
    totals: {
      revenue: round(totals.revenue),
      costedRevenue: round(totals.costedRevenue),
      uncostedRevenue: round(totals.uncostedRevenue),
      costCoveragePercent:
        totals.revenue > 0 ? round((totals.costedRevenue / totals.revenue) * 100, 1) : null,
      cogs: round(totals.cogs),
      grossProfit: round(totals.costedRevenue - totals.cogs),
      grossMarginPercent:
        totals.costedRevenue > 0
          ? round(((totals.costedRevenue - totals.cogs) / totals.costedRevenue) * 100, 1)
          : null,
      sellingCosts: round(totals.sellingCosts),
      contribution: round(totalContribution),
      contributionMarginPercent:
        totals.costedRevenue > 0
          ? round((totalContribution / totals.costedRevenue) * 100, 1)
          : null,
      lines: totals.lines,
      lossLines: totals.lossLines,
    },
    products: rows,
    monthly: [...monthly.values()]
      .sort((a, b) => a.month.localeCompare(b.month))
      .map((m) => {
        const contribution = m.costedRevenue - m.cogs - m.sellingCosts;
        return {
          month: m.month,
          revenue: round(m.revenue),
          cogs: round(m.cogs),
          contribution: round(contribution),
          contributionMarginPercent:
            m.costedRevenue > 0 ? round((contribution / m.costedRevenue) * 100, 1) : null,
          uncostedRevenue: round(m.uncostedRevenue),
        };
      }),
    belowCost: belowCost.slice(0, 50),
    belowCostCount: belowCost.length,
    warnings,
  };
};

/**
 * Change from `previous` to `current`. The percentage is only given when the
 * previous value is positive: growth "from a loss" or "from zero" isn't a
 * meaningful percentage, so callers show the absolute change instead.
 */
const change = (current, previous) => {
  const cur = current ?? null;
  const prev = previous ?? null;
  if (cur == null && prev == null) return null;
  return {
    current: cur,
    previous: prev,
    change: round((cur || 0) - (prev || 0)),
    percent: prev > 0 && cur != null ? round(((cur - prev) / prev) * 100, 1) : null,
  };
};

/** Margins move in percentage points, not percent. */
const pointsChange = (current, previous) =>
  current == null || previous == null
    ? null
    : { current, previous, points: round(current - previous, 1) };

/** Growth of a report against the same-length period before it. */
const compareReports = (current, previous) => {
  const units = (report) => report.products.reduce((sum, p) => sum + (p.unitsSold || 0), 0);
  const previousById = new Map(
    previous.products.map((p) => [p.productId || `name:${p.productName}`, p]),
  );

  const productGrowth = {};
  for (const product of current.products) {
    const key = product.productId || `name:${product.productName}`;
    const before = previousById.get(key);
    productGrowth[key] = before
      ? {
          revenue: change(product.revenue, before.revenue),
          unitsSold: change(product.unitsSold, before.unitsSold),
          contribution:
            product.status === "no_cost" || before.status === "no_cost"
              ? null
              : change(product.contribution, before.contribution),
          margin: pointsChange(product.contributionMarginPercent, before.contributionMarginPercent),
        }
      : { isNew: true };
  }

  // Month-over-month within the period, the first month against the last
  // month of the previous period.
  const months = [...previous.monthly.slice(-1), ...current.monthly];
  const monthlyGrowth = current.monthly.map((month) => {
    const index = months.indexOf(month);
    const before = index > 0 ? months[index - 1] : null;
    return {
      month: month.month,
      revenue: before ? change(month.revenue, before.revenue) : null,
      margin: before
        ? pointsChange(month.contributionMarginPercent, before.contributionMarginPercent)
        : null,
    };
  });

  return {
    growth: {
      revenue: change(current.totals.revenue, previous.totals.revenue),
      cogs: change(current.totals.cogs, previous.totals.cogs),
      grossProfit: change(current.totals.grossProfit, previous.totals.grossProfit),
      contribution: change(current.totals.contribution, previous.totals.contribution),
      unitsSold: change(round(units(current), 3), round(units(previous), 3)),
      lines: change(current.totals.lines, previous.totals.lines),
      contributionMargin: pointsChange(
        current.totals.contributionMarginPercent,
        previous.totals.contributionMarginPercent,
      ),
      grossMargin: pointsChange(current.totals.grossMarginPercent, previous.totals.grossMarginPercent),
      hasPrevious: previous.totals.lines > 0,
    },
    productGrowth,
    monthlyGrowth,
  };
};

module.exports = {
  compareReports,
  GRAMS_PER_UNIT,
  lineCost,
  summariseSheet,
  pricePoints,
  marginAt,
  pickVersion,
  toSalesUnits,
  toBase,
  buildProfitabilityReport,
};
