const mongoose = require("mongoose");
const CostSheet = require("../models/CostSheet");
const CostingSettings = require("../models/CostingSettings");
const Product = require("../models/Product");
const Order = require("../models/Oder");
const Invoice = require("../models/Invoice");
const PurchaseOrder = require("../models/PurchaseOrder");
const costing = require("../services/costingService");
const salesGeo = require("../services/salesGeo");

const { COST_CATEGORIES } = CostSheet;

const fail = (res, error, fallback) => {
  const status = error.status || (error.name === "ValidationError" ? 400 : 500);
  if (status >= 500) console.error(fallback, error);
  return res.status(status).json({ message: error.status ? error.message : fallback });
};

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

const loadSettings = async () => {
  const settings =
    (await CostingSettings.findOne({ key: "default" }).lean()) || {
      baseCurrency: "LKR",
      fxRates: {},
    };
  return {
    baseCurrency: settings.baseCurrency || "LKR",
    fxRates: Object.fromEntries(Object.entries(settings.fxRates || {})),
    updatedAt: settings.updatedAt,
    updatedBy: settings.updatedBy,
  };
};

/** Every cost-sheet version, grouped by product and sorted oldest first. */
const loadSheetsByProduct = async () => {
  const sheets = await CostSheet.find().sort({ effectiveFrom: 1, version: 1 }).lean();
  const byProduct = new Map();
  for (const sheet of sheets) {
    const key = String(sheet.productId);
    if (!byProduct.has(key)) byProduct.set(key, []);
    byProduct.get(key).push(sheet);
  }
  return byProduct;
};

/** The version in force now: the latest effectiveFrom not in the future. */
const currentVersion = (versions) => {
  if (!versions?.length) return null;
  return costing.pickVersion(versions, new Date()).sheet;
};

exports.getSettings = async (req, res) => {
  try {
    res.json(await loadSettings());
  } catch (error) {
    fail(res, error, "Unable to load costing settings.");
  }
};

exports.updateSettings = async (req, res) => {
  try {
    const fxRates = {};
    for (const [code, value] of Object.entries(req.body?.fxRates || {})) {
      const currency = String(code).trim().toUpperCase();
      const rate = Number(value);
      if (!/^[A-Z]{3}$/.test(currency)) throw badRequest(`Invalid currency code: ${code}`);
      if (!(rate > 0)) throw badRequest(`Exchange rate for ${currency} must be above zero.`);
      fxRates[currency] = rate;
    }
    await CostingSettings.updateOne(
      { key: "default" },
      { $set: { fxRates, updatedBy: req.userData?.userId } },
      { upsert: true },
    );
    res.json(await loadSettings());
  } catch (error) {
    fail(res, error, "Unable to save costing settings.");
  }
};

/** Every product with its current cost sheet and the price checks that follow. */
exports.getOverview = async (req, res) => {
  try {
    const [products, sheetsByProduct, settings] = await Promise.all([
      Product.find().select("productName price discount type availability").lean(),
      loadSheetsByProduct(),
      loadSettings(),
    ]);

    const rows = products.map((product) => {
      const versions = sheetsByProduct.get(String(product._id)) || [];
      const current = currentVersion(versions);
      const currentIndex = current ? versions.indexOf(current) : -1;
      const previous = currentIndex > 0 ? versions[currentIndex - 1] : null;
      const scheduled = versions.filter(
        (v) => new Date(v.effectiveFrom).getTime() > Date.now(),
      );
      const effectiveListPrice =
        Number(product.price || 0) * (1 - Number(product.discount || 0) / 100);

      let pricing = null;
      if (current) {
        const unitCost = costing.toBase(
          current.unitCost,
          current.currency,
          settings.baseCurrency,
          settings.fxRates,
        );
        const sellingPercent =
          Number(current.paymentFeePercent || 0) + Number(current.otherSellingPercent || 0);
        const points =
          unitCost != null
            ? costing.pricePoints(unitCost, sellingPercent, current.targetMarginPercent)
            : {};
        const atList =
          unitCost != null
            ? costing.marginAt(effectiveListPrice, unitCost, sellingPercent)
            : {};
        pricing = {
          unitCost,
          breakEvenPrice: points.breakEvenPrice ?? null,
          targetPrice: points.targetPrice ?? null,
          listPriceProfit: atList.profit ?? null,
          listPriceMarginPercent: atList.marginPercent ?? null,
          costChangePercent:
            previous && previous.unitCost > 0
              ? ((current.unitCost - previous.unitCost) / previous.unitCost) * 100
              : null,
        };
      }

      return {
        productId: product._id,
        productName: product.productName,
        type: product.type,
        availability: product.availability,
        listPrice: product.price,
        discountPercent: product.discount || 0,
        effectiveListPrice,
        versionCount: versions.length,
        scheduledVersions: scheduled.length,
        current,
        pricing,
      };
    });

    res.json({ ...settings, products: rows });
  } catch (error) {
    fail(res, error, "Unable to load cost sheets.");
  }
};

exports.getHistory = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.productId)) throw badRequest("Invalid product id.");
    const versions = await CostSheet.find({ productId: req.params.productId })
      .sort({ effectiveFrom: -1, version: -1 })
      .lean();
    res.json(versions);
  } catch (error) {
    fail(res, error, "Unable to load cost history.");
  }
};

const cleanLines = (lines) => {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw badRequest("Add at least one cost line.");
  }
  return lines.map((line, index) => {
    const label = `Line ${index + 1}`;
    if (!COST_CATEGORIES.includes(line.category)) throw badRequest(`${label}: unknown category.`);
    const name = String(line.name || "").trim();
    if (!name) throw badRequest(`${label}: name is required.`);
    const quantity = Number(line.quantity);
    const unitCost = Number(line.unitCost);
    const lossPercent = Number(line.lossPercent || 0);
    if (!(quantity >= 0)) throw badRequest(`${label}: quantity must be zero or more.`);
    if (!(unitCost >= 0)) throw badRequest(`${label}: cost must be zero or more.`);
    if (!(lossPercent >= 0 && lossPercent <= 95)) {
      throw badRequest(`${label}: loss must be between 0 and 95%.`);
    }
    return {
      category: line.category,
      name,
      quantity,
      unit: String(line.unit || "pcs").trim(),
      unitCost,
      lossPercent,
      source: line.source === "purchase_order" ? "purchase_order" : "manual",
      sourceNote: line.sourceNote ? String(line.sourceNote).trim() : undefined,
    };
  });
};

const percentField = (value, label, max) => {
  const parsed = Number(value || 0);
  if (!(parsed >= 0 && parsed <= max)) throw badRequest(`${label} must be between 0 and ${max}%.`);
  return parsed;
};

/** Saves a new version; earlier versions stay untouched for historical reports. */
exports.createVersion = async (req, res) => {
  try {
    const body = req.body || {};
    if (!mongoose.isValidObjectId(body.productId)) throw badRequest("Choose a product.");
    const product = await Product.findById(body.productId).select("productName").lean();
    if (!product) throw badRequest("Product not found.");

    const lines = cleanLines(body.lines);
    const paymentFeePercent = percentField(body.paymentFeePercent, "Payment fee", 50);
    const otherSellingPercent = percentField(body.otherSellingPercent, "Other selling costs", 50);
    const targetMarginPercent = percentField(body.targetMarginPercent, "Target margin", 90);
    if (paymentFeePercent + otherSellingPercent + targetMarginPercent >= 100) {
      throw badRequest("Selling costs plus target margin must be under 100%.");
    }
    const effectiveFrom = body.effectiveFrom ? new Date(body.effectiveFrom) : new Date();
    if (Number.isNaN(effectiveFrom.getTime())) throw badRequest("Invalid effective date.");
    const netWeightGrams = body.salesUnit?.netWeightGrams;
    if (netWeightGrams != null && netWeightGrams !== "" && !(Number(netWeightGrams) > 0)) {
      throw badRequest("Net weight must be above zero.");
    }

    const { unitCost } = costing.summariseSheet({ lines });
    const last = await CostSheet.findOne({ productId: body.productId })
      .sort({ version: -1 })
      .select("version")
      .lean();

    const sheet = await CostSheet.create({
      productId: body.productId,
      productName: product.productName,
      version: (last?.version || 0) + 1,
      effectiveFrom,
      currency: "LKR",
      salesUnit: {
        label: String(body.salesUnit?.label || "1 unit").trim(),
        netWeightGrams:
          netWeightGrams == null || netWeightGrams === "" ? undefined : Number(netWeightGrams),
      },
      lines,
      paymentFeePercent,
      otherSellingPercent,
      targetMarginPercent,
      unitCost,
      notes: body.notes ? String(body.notes).trim() : undefined,
      createdBy: req.userData?.userId,
    });
    res.status(201).json(sheet);
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ message: "Someone saved this product at the same time. Reload and try again." });
    }
    fail(res, error, "Unable to save cost sheet.");
  }
};

exports.deleteVersion = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) throw badRequest("Invalid cost sheet id.");
    const deleted = await CostSheet.findByIdAndDelete(req.params.id).lean();
    if (!deleted) return res.status(404).json({ message: "Cost sheet not found." });
    res.json({ message: "Version deleted." });
  } catch (error) {
    fail(res, error, "Unable to delete cost sheet.");
  }
};

/**
 * What was actually paid for materials, from purchase orders that were
 * accepted or received, so cost lines can use real prices.
 */
exports.getMaterialPrices = async (req, res) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 365, 1), 3650);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const orders = await PurchaseOrder.find({
      orderStatus: { $in: ["accepted", "completed"] },
      createdAt: { $gte: since },
    })
      .select("supplierName currency items createdAt receivedAt")
      .lean();

    const groups = new Map();
    for (const order of orders) {
      const date = order.receivedAt || order.createdAt;
      for (const item of order.items || []) {
        const quantity = Number(item.quantity) || 0;
        const unitPrice = Number(item.unitPrice) || 0;
        if (!(quantity > 0) || !(unitPrice > 0)) continue;
        const key = [
          item.productName.trim().toLowerCase(),
          (item.grade || "").trim().toLowerCase(),
          (item.unit || "kg").toLowerCase(),
          order.currency || "USD",
        ].join("|");
        if (!groups.has(key)) {
          groups.set(key, {
            productName: item.productName.trim(),
            grade: item.grade || "",
            unit: item.unit || "kg",
            currency: order.currency || "USD",
            materialCategory: item.materialCategory || "other",
            totalQuantity: 0,
            totalSpend: 0,
            orders: 0,
            lowestPrice: unitPrice,
            highestPrice: unitPrice,
            lastPrice: unitPrice,
            lastDate: date,
            lastSupplier: order.supplierName,
          });
        }
        const group = groups.get(key);
        group.totalQuantity += quantity;
        group.totalSpend += quantity * unitPrice;
        group.orders += 1;
        group.lowestPrice = Math.min(group.lowestPrice, unitPrice);
        group.highestPrice = Math.max(group.highestPrice, unitPrice);
        if (new Date(date) >= new Date(group.lastDate)) {
          group.lastPrice = unitPrice;
          group.lastDate = date;
          group.lastSupplier = order.supplierName;
        }
      }
    }

    const prices = [...groups.values()]
      .map((group) => ({
        ...group,
        averagePrice: group.totalSpend / group.totalQuantity,
      }))
      .sort(
        (a, b) =>
          (a.materialCategory === "cinnamon" ? 0 : 1) - (b.materialCategory === "cinnamon" ? 0 : 1) ||
          new Date(b.lastDate) - new Date(a.lastDate),
      );
    res.json({ days, prices });
  } catch (error) {
    fail(res, error, "Unable to load purchase prices.");
  }
};

const parseDate = (value, fallback, endOfDay) => {
  if (!value) return fallback;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw badRequest(`Invalid date: ${value}`);
  if (endOfDay && /^\d{4}-\d{2}-\d{2}$/.test(value)) date.setUTCHours(23, 59, 59, 999);
  return date;
};

/**
 * Sale lines between two dates. Revenue comes from web orders plus commercial
 * invoices that weren't raised from a web order (those would be counted twice).
 * Proformas are quotes, not sales, and are left out.
 */
const loadSales = async ({ from, to, includeUnpaid, sources, productsById, productIdByName, settings }) => {
  const sales = [];

  if (sources.includes("orders")) {
    const orders = await Order.find({
      status: { $ne: "Cancelled" },
      paymentStatus: includeUnpaid
        ? { $nin: ["Failed", "Refunded"] }
        : "Paid",
      $or: [
        { paymentConfirmedAt: { $gte: from, $lte: to } },
        { paymentConfirmedAt: null, createdAt: { $gte: from, $lte: to } },
      ],
    })
      .select("items paymentMethod payableTransactionId paymentConfirmedAt createdAt shippingAddress user")
      .populate("user", "firstName lastName")
      .lean();
    for (const order of orders) {
      const date = order.paymentConfirmedAt || order.createdAt;
      const gatewayFee =
        order.paymentMethod === "online" ||
        (!order.paymentMethod && Boolean(order.payableTransactionId));
      for (const item of order.items || []) {
        sales.push({
          source: "order",
          reference: String(order._id),
          date,
          productId: item.product ? String(item.product) : null,
          productName:
            item.productName || productsById.get(String(item.product))?.productName,
          quantity: Number(item.quantity) || 0,
          quantityUnit: "",
          revenue: (Number(item.price) || 0) * (Number(item.quantity) || 0),
          currency: settings.baseCurrency,
          gatewayFee,
          address: order.shippingAddress,
          customer: [order.user?.firstName, order.user?.lastName].filter(Boolean).join(" "),
        });
      }
    }
  }

  if (sources.includes("invoices")) {
    const invoices = await Invoice.find({
      type: "COMMERCIAL",
      orderId: null,
      paymentStatus: includeUnpaid ? { $ne: "failed" } : "paid",
      date: { $gte: from, $lte: to },
    })
      .select("documentId date currency items buyer")
      .lean();
    for (const invoice of invoices) {
      for (const item of invoice.items || []) {
        const productId =
          (item.productId && productsById.has(String(item.productId))
            ? String(item.productId)
            : null) ||
          productIdByName.get(String(item.productName || "").trim().toLowerCase()) ||
          null;
        sales.push({
          source: "invoice",
          reference: invoice.documentId || String(invoice._id),
          date: invoice.date,
          productId,
          productName: item.productName,
          quantity: Number(item.quantity) || 0,
          quantityUnit: item.quantityUnit,
          revenue:
            item.lineTotal != null
              ? Number(item.lineTotal)
              : (Number(item.price) || 0) * (Number(item.quantity) || 0),
          currency: invoice.currency || "USD",
          gatewayFee: false,
          address: invoice.buyer?.address,
          customer: invoice.buyer?.name,
        });
      }
    }
  }
  return sales;
};

/**
 * Sales compared with cost. Revenue comes from web orders plus commercial
 * invoices that weren't raised from a web order (those would be counted twice).
 * Proformas are quotes, not sales, and are left out.
 */
/** Report filters, shared so the report and the map always agree. */
const parseFilters = (query) => {
  const to = parseDate(query.to, new Date(), true);
  const from = parseDate(
    query.from,
    new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth() - 5, 1)),
  );
  if (from > to) throw badRequest("Start date must be before end date.");
  return {
    from,
    to,
    includeUnpaid: query.includeUnpaid === "true",
    sources: String(query.sources || "orders,invoices").split(","),
  };
};

exports.getProfitability = async (req, res) => {
  try {
    const { from, to, includeUnpaid, sources } = parseFilters(req.query);

    const [products, sheetsByProduct, settings] = await Promise.all([
      Product.find().select("productName price discount").lean(),
      loadSheetsByProduct(),
      loadSettings(),
    ]);
    const productsById = new Map(products.map((p) => [String(p._id), p]));
    const productIdByName = new Map(
      products.map((p) => [p.productName.trim().toLowerCase(), String(p._id)]),
    );
    const loadPeriod = (periodFrom, periodTo) =>
      loadSales({
        from: periodFrom,
        to: periodTo,
        includeUnpaid,
        sources,
        productsById,
        productIdByName,
        settings,
      }).then((sales) =>
        costing.buildProfitabilityReport({
          sales,
          sheetsByProduct,
          products: productsById,
          baseCurrency: settings.baseCurrency,
          fxRates: settings.fxRates,
        }),
      );

    // Growth compares with the same-length period just before this one.
    const length = to.getTime() - from.getTime();
    const previousTo = new Date(from.getTime() - 1);
    const previousFrom = new Date(previousTo.getTime() - length);
    const [report, previous] = await Promise.all([
      loadPeriod(from, to),
      loadPeriod(previousFrom, previousTo),
    ]);
    const growth = costing.compareReports(report, previous);

    res.json({
      ...report,
      ...growth,
      period: { from, to },
      previousPeriod: { from: previousFrom, to: previousTo },
      filters: { includeUnpaid, sources },
      fxRates: settings.fxRates,
    });
  } catch (error) {
    fail(res, error, "Unable to build the cost vs sales report.");
  }
};

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Where sales come from: revenue grouped by town (Sri Lanka) or country
 * (exports), located from the order's shipping address or the invoice buyer's
 * address. Addresses are matched against a built-in list; nothing is sent to
 * an outside geocoding service.
 */
exports.getSalesMap = async (req, res) => {
  try {
    const { from, to, includeUnpaid, sources } = parseFilters(req.query);
    const [products, settings] = await Promise.all([
      Product.find().select("productName").lean(),
      loadSettings(),
    ]);
    const productsById = new Map(products.map((p) => [String(p._id), p]));
    const productIdByName = new Map(
      products.map((p) => [p.productName.trim().toLowerCase(), String(p._id)]),
    );
    const sales = await loadSales({
      from,
      to,
      includeUnpaid,
      sources,
      productsById,
      productIdByName,
      settings,
    });

    // One entry per order / invoice, not per line.
    const documents = new Map();
    let missingFxLines = 0;
    for (const sale of sales) {
      const revenue = costing.toBase(
        Number(sale.revenue) || 0,
        sale.currency,
        settings.baseCurrency,
        settings.fxRates,
      );
      if (revenue == null) {
        missingFxLines += 1;
        continue;
      }
      const key = `${sale.source}:${sale.reference}`;
      if (!documents.has(key)) {
        documents.set(key, {
          source: sale.source,
          reference: sale.reference,
          date: sale.date,
          customer: sale.customer || "",
          address: sale.address || "",
          revenue: 0,
          units: 0,
          products: new Map(),
        });
      }
      const doc = documents.get(key);
      doc.revenue += revenue;
      doc.units += Number(sale.quantity) || 0;
      const name = sale.productName || "Product";
      doc.products.set(name, (doc.products.get(name) || 0) + revenue);
    }

    const places = new Map();
    const unmatched = [];
    for (const doc of documents.values()) {
      const place = salesGeo.locate(doc.address, { preferCountry: doc.source === "invoice" });
      const entry = {
        source: doc.source,
        reference: doc.reference,
        date: doc.date,
        customer: doc.customer,
        address: doc.address,
        revenue: round2(doc.revenue),
      };
      if (!place) {
        unmatched.push(entry);
        continue;
      }
      if (!places.has(place.key)) {
        places.set(place.key, { ...place, orders: 0, revenue: 0, units: 0, products: new Map(), entries: [] });
      }
      const bucket = places.get(place.key);
      bucket.orders += 1;
      bucket.revenue += doc.revenue;
      bucket.units += doc.units;
      for (const [name, amount] of doc.products) {
        bucket.products.set(name, (bucket.products.get(name) || 0) + amount);
      }
      bucket.entries.push(entry);
    }

    const totalRevenue = [...documents.values()].reduce((sum, d) => sum + d.revenue, 0);
    const placeList = [...places.values()]
      .map((p) => ({
        key: p.key,
        name: p.name,
        kind: p.kind,
        lat: p.lat,
        lng: p.lng,
        orders: p.orders,
        units: Math.round(p.units * 1000) / 1000,
        revenue: round2(p.revenue),
        revenueShare: totalRevenue > 0 ? Math.round((p.revenue / totalRevenue) * 1000) / 10 : 0,
        averageOrder: round2(p.revenue / p.orders),
        topProducts: [...p.products.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map(([name, revenue]) => ({ name, revenue: round2(revenue) })),
        entries: p.entries.sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 50),
      }))
      .sort((a, b) => b.revenue - a.revenue);

    res.json({
      baseCurrency: settings.baseCurrency,
      period: { from, to },
      totals: {
        orders: documents.size,
        located: documents.size - unmatched.length,
        revenue: round2(totalRevenue),
        places: placeList.length,
      },
      places: placeList,
      unmatched: unmatched.sort((a, b) => b.revenue - a.revenue).slice(0, 100),
      unmatchedCount: unmatched.length,
      missingFxLines,
    });
  } catch (error) {
    fail(res, error, "Unable to build the sales map.");
  }
};
