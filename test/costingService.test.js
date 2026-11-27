const assert = require("node:assert/strict");
const test = require("node:test");
const costing = require("../services/costingService");

const PRODUCT = "6ac4d096b665641acd97437e";

const sheet = (overrides = {}) => ({
  productId: PRODUCT,
  version: 1,
  effectiveFrom: "2026-01-01T00:00:00Z",
  currency: "LKR",
  salesUnit: { label: "100 g pack", netWeightGrams: 100 },
  paymentFeePercent: 3,
  otherSellingPercent: 2,
  targetMarginPercent: 30,
  unitCost: 500,
  lines: [],
  ...overrides,
});

const sale = (overrides = {}) => ({
  source: "order",
  reference: "o1",
  date: "2026-02-10T00:00:00Z",
  productId: PRODUCT,
  productName: "Alba 100g",
  quantity: 2,
  quantityUnit: "",
  revenue: 2000,
  currency: "LKR",
  gatewayFee: true,
  ...overrides,
});

const report = (sales, versions = [sheet()], fxRates = {}) =>
  costing.buildProfitabilityReport({
    sales,
    sheetsByProduct: new Map(versions.length ? [[PRODUCT, versions]] : []),
    products: new Map([[PRODUCT, { productName: "Alba 100g", price: 1100, discount: 0 }]]),
    baseCurrency: "LKR",
    fxRates,
  });

test("line cost is grossed up for processing loss", () => {
  // 0.1 kg at 4,000/kg with 20% loss: must buy 0.125 kg.
  assert.equal(
    costing.lineCost({ quantity: 0.1, unitCost: 4000, lossPercent: 20 }),
    500,
  );
  const { unitCost, byCategory } = costing.summariseSheet({
    lines: [
      { category: "raw_material", quantity: 0.1, unitCost: 4000, lossPercent: 20 },
      { category: "packaging", quantity: 1, unitCost: 60 },
    ],
  });
  assert.equal(unitCost, 560);
  assert.equal(byCategory.packaging, 60);
});

test("break-even and target prices account for selling fees", () => {
  const points = costing.pricePoints(500, 5, 30);
  assert.ok(Math.abs(points.breakEvenPrice - 500 / 0.95) < 1e-9);
  assert.ok(Math.abs(points.targetPrice - 500 / 0.65) < 1e-9);
  assert.equal(costing.pricePoints(500, 60, 50).targetPrice, null);
});

test("each sale uses the cost version in force on its date", () => {
  const versions = [
    sheet({ version: 1, effectiveFrom: "2026-01-01", unitCost: 500 }),
    sheet({ version: 2, effectiveFrom: "2026-03-01", unitCost: 700 }),
  ];
  assert.equal(costing.pickVersion(versions, "2026-02-15").sheet.version, 1);
  assert.equal(costing.pickVersion(versions, "2026-03-01").sheet.version, 2);
  const early = costing.pickVersion(versions, "2025-12-01");
  assert.equal(early.sheet.version, 1);
  assert.equal(early.estimated, true);
});

test("weights are converted to sales units; unknown weights are not guessed", () => {
  assert.equal(costing.toSalesUnits(1.5, "kg", 100), 15);
  assert.equal(costing.toSalesUnits(4, "pcs", 100), 4);
  assert.equal(costing.toSalesUnits(4, "", undefined), 4);
  assert.equal(costing.toSalesUnits(2, "kg", undefined), null);
});

test("report computes contribution after cost and fees", () => {
  const result = report([sale()]);
  const row = result.products[0];
  // Revenue 2000, COGS 2 x 500, fees 5% of 2000.
  assert.equal(row.cogs, 1000);
  assert.equal(row.sellingCosts, 100);
  assert.equal(row.contribution, 900);
  assert.equal(row.contributionMarginPercent, 45);
  assert.equal(row.avgSellingPrice, 1000);
  assert.equal(row.status, "healthy");
  assert.equal(result.totals.costCoveragePercent, 100);
});

test("gateway fee only applies to sales paid through the gateway", () => {
  const row = report([sale({ gatewayFee: false })]).products[0];
  assert.equal(row.sellingCosts, 40); // only the 2% other selling cost
});

test("sales below cost are flagged with their loss", () => {
  const result = report([sale({ revenue: 900 })]);
  assert.equal(result.products[0].status, "loss");
  assert.equal(result.belowCost.length, 1);
  assert.equal(result.belowCost[0].unitPrice, 450);
  assert.ok(result.belowCost[0].loss > 0);
});

test("uncosted revenue is reported, not treated as pure profit", () => {
  const result = report([sale()], []);
  assert.equal(result.products[0].status, "no_cost");
  assert.equal(result.totals.costedRevenue, 0);
  assert.equal(result.totals.uncostedRevenue, 2000);
  assert.equal(result.totals.contributionMarginPercent, null);
  assert.ok(result.warnings.some((w) => w.code === "no_cost_sheet"));
});

test("foreign-currency sales need a rate and are excluded without one", () => {
  const usd = sale({ source: "invoice", currency: "USD", revenue: 10, gatewayFee: false });
  const missing = report([usd]);
  assert.equal(missing.totals.revenue, 0);
  assert.ok(missing.warnings.some((w) => w.code === "missing_fx" && w.currency === "USD"));

  const converted = report([usd], [sheet()], { USD: 300 });
  assert.equal(converted.totals.revenue, 3000);
});

test("growth compares with the previous period, in % and margin points", () => {
  const now = report([sale({ revenue: 3000, quantity: 3 })]);
  const before = report([sale({ revenue: 2000, date: "2026-01-10T00:00:00Z" })]);
  const { growth, productGrowth, monthlyGrowth } = costing.compareReports(now, before);

  assert.equal(growth.revenue.percent, 50);
  assert.equal(growth.revenue.change, 1000);
  assert.equal(growth.unitsSold.percent, 50);
  assert.equal(growth.hasPrevious, true);
  // Margin moves in points: 45% → (3000-1500-150)/3000 = 45%.
  assert.equal(growth.contributionMargin.points, 0);
  assert.equal(productGrowth[PRODUCT].revenue.percent, 50);
  // First month is compared with the last month of the previous period.
  assert.equal(monthlyGrowth[0].revenue.percent, 50);
});

test("growth isn't a percentage when the previous period had nothing or a loss", () => {
  const now = report([sale()]);
  const empty = report([]);
  const { growth, productGrowth } = costing.compareReports(now, empty);
  assert.equal(growth.revenue.percent, null);
  assert.equal(growth.revenue.change, 2000);
  assert.equal(growth.hasPrevious, false);
  assert.equal(productGrowth[PRODUCT].isNew, true);

  const loss = report([sale({ revenue: 900, date: "2026-01-10T00:00:00Z" })]);
  const fromLoss = costing.compareReports(now, loss);
  assert.equal(fromLoss.growth.contribution.percent, null);
  assert.ok(fromLoss.growth.contribution.change > 0);
});

test("addresses are placed by town without confusing street names", () => {
  const { locate } = require("../services/salesGeo");
  assert.equal(locate("No 12, Galle Road, Colombo 03").name, "Colombo");
  assert.equal(locate("45/2 Kandy Road, Kiribathgoda").name, "Kiribathgoda");
  assert.equal(locate("Church St, Galle Fort, Galle").name, "Galle");
  assert.equal(locate("12 Main St, Mount Lavinia").name, "Mount Lavinia");
  assert.equal(locate("Flat 4, Baker Street, London, UK").name, "United Kingdom");
  assert.equal(locate("No 5, Kandy, Sri Lanka").name, "Kandy");
  assert.equal(locate("somewhere unknown"), null);
  assert.equal(locate(""), null);
});
