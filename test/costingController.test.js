const assert = require("node:assert/strict");
const test = require("node:test");
const CostSheet = require("../models/CostSheet");
const CostingSettings = require("../models/CostingSettings");
const Product = require("../models/Product");
const Order = require("../models/Oder");
const Invoice = require("../models/Invoice");
const controller = require("../controllers/costingController");

const PRODUCT_ID = "6ac4d096b665641acd97437e";

/** Mimics a Mongoose query: chainable select/sort, resolved by lean(). */
const query = (result) => {
  const chain = {
    select: () => chain,
    sort: () => chain,
    populate: () => chain,
    lean: async () => result,
  };
  return chain;
};

const withStubs = async (stubs, callback) => {
  const targets = { CostSheet, CostingSettings, Product, Order, Invoice };
  const originals = [];
  for (const [model, methods] of Object.entries(stubs)) {
    for (const [name, fn] of Object.entries(methods)) {
      originals.push([targets[model], name, targets[model][name]]);
      targets[model][name] = fn;
    }
  }
  try {
    await callback();
  } finally {
    for (const [target, name, fn] of originals) target[name] = fn;
  }
};

const call = async (handler, req) => {
  let statusCode = 200;
  let body;
  const res = {
    status(code) {
      statusCode = code;
      return res;
    },
    json(payload) {
      body = payload;
      return res;
    },
  };
  await handler({ query: {}, params: {}, body: {}, userData: { userId: "admin" }, ...req }, res);
  return { statusCode, body };
};

test("profitability counts paid web orders and stand-alone commercial invoices", async () => {
  const filters = {};
  await withStubs(
    {
      Product: {
        find: () => query([{ _id: PRODUCT_ID, productName: "Alba 100g", price: 1200, discount: 0 }]),
      },
      CostSheet: {
        find: () =>
          query([
            {
              productId: PRODUCT_ID,
              version: 1,
              effectiveFrom: new Date("2026-01-01"),
              currency: "LKR",
              unitCost: 600,
              salesUnit: { label: "100 g pack", netWeightGrams: 100 },
              paymentFeePercent: 3,
              otherSellingPercent: 0,
              targetMarginPercent: 30,
            },
          ]),
      },
      CostingSettings: { findOne: () => query({ baseCurrency: "LKR", fxRates: { USD: 300 } }) },
      Order: {
        find: (filter) => {
          filters.order = filter;
          return query([
            {
              _id: "o1",
              paymentMethod: "online",
              paymentConfirmedAt: new Date("2026-03-05"),
              items: [{ product: PRODUCT_ID, productName: "Alba 100g", quantity: 10, price: 1200 }],
            },
          ]);
        },
      },
      Invoice: {
        find: (filter) => {
          filters.invoice = filter;
          return query([
            {
              documentId: "INV-9",
              date: new Date("2026-03-10"),
              currency: "USD",
              // Billed by weight and matched by name: 2 kg = 20 packs.
              items: [{ productName: "alba 100g", quantity: 2, quantityUnit: "kg", lineTotal: 50 }],
            },
          ]);
        },
      },
    },
    async () => {
      const { statusCode, body } = await call(controller.getProfitability, {
        query: { from: "2026-03-01", to: "2026-03-31" },
      });
      assert.equal(statusCode, 200);

      assert.equal(filters.order.paymentStatus, "Paid");
      assert.deepEqual(filters.order.status, { $ne: "Cancelled" });
      assert.equal(filters.invoice.type, "COMMERCIAL");
      assert.equal(filters.invoice.orderId, null);
      assert.equal(filters.invoice.paymentStatus, "paid");

      const row = body.products[0];
      // Order: 12,000 revenue; invoice: USD 50 x 300 = 15,000.
      assert.equal(row.revenue, 27000);
      assert.equal(row.unitsSold, 30);
      assert.equal(row.cogs, 18000);
      // Gateway fee only on the online order: 3% of 12,000.
      assert.equal(row.sellingCosts, 360);
      assert.equal(row.contribution, 8640);
      assert.equal(row.contributionMarginPercent, 32);
      assert.equal(row.targetMarginPercent, 30);
      assert.equal(row.status, "healthy"); // 32% beats the 30% target
    },
  );
});

test("a new cost version is numbered after the last one and its cost is computed", async () => {
  let created;
  await withStubs(
    {
      Product: { findById: () => query({ productName: "Alba 100g" }) },
      CostSheet: {
        findOne: () => query({ version: 2 }),
        create: async (doc) => {
          created = doc;
          return doc;
        },
      },
    },
    async () => {
      const { statusCode } = await call(controller.createVersion, {
        body: {
          productId: PRODUCT_ID,
          salesUnit: { label: "100 g pack", netWeightGrams: 100 },
          lines: [
            { category: "raw_material", name: "Cinnamon", quantity: 0.1, unit: "kg", unitCost: 4000, lossPercent: 20 },
            { category: "packaging", name: "Pouch", quantity: 1, unit: "pcs", unitCost: 40 },
          ],
          paymentFeePercent: 3,
          targetMarginPercent: 30,
        },
      });
      assert.equal(statusCode, 201);
      assert.equal(created.version, 3);
      assert.equal(created.unitCost, 540);
    },
  );
});

test("cost versions reject impossible margins", async () => {
  await withStubs(
    { Product: { findById: () => query({ productName: "Alba 100g" }) } },
    async () => {
      const { statusCode, body } = await call(controller.createVersion, {
        body: {
          productId: PRODUCT_ID,
          lines: [{ category: "packaging", name: "Pouch", quantity: 1, unitCost: 40 }],
          paymentFeePercent: 20,
          otherSellingPercent: 20,
          targetMarginPercent: 60,
        },
      });
      assert.equal(statusCode, 400);
      assert.match(body.message, /under 100%/);
    },
  );
});

test("the sales map groups orders by town and export invoices by country", async () => {
  await withStubs(
    {
      Product: { find: () => query([{ _id: PRODUCT_ID, productName: "Alba 100g" }]) },
      CostingSettings: { findOne: () => query({ baseCurrency: "LKR", fxRates: { USD: 300 } }) },
      Order: {
        find: () =>
          query([
            {
              _id: "o1",
              paymentConfirmedAt: new Date("2026-03-05"),
              shippingAddress: "No 12, Galle Road, Colombo 03",
              user: { firstName: "Ana", lastName: "Perera" },
              items: [{ product: PRODUCT_ID, quantity: 2, price: 1000 }],
            },
            {
              _id: "o2",
              paymentConfirmedAt: new Date("2026-03-06"),
              shippingAddress: "45 Temple Road, Kandy",
              user: { firstName: "Kasun" },
              items: [{ product: PRODUCT_ID, quantity: 1, price: 1000 }],
            },
            {
              _id: "o3",
              paymentConfirmedAt: new Date("2026-03-07"),
              shippingAddress: "Somewhere we can't place",
              items: [{ product: PRODUCT_ID, quantity: 1, price: 500 }],
            },
          ]),
      },
      Invoice: {
        find: () =>
          query([
            {
              documentId: "INV-9",
              date: new Date("2026-03-10"),
              currency: "USD",
              buyer: { name: "Spice Co", address: "12 Kandy Street, Toronto, Canada" },
              items: [{ productName: "Alba 100g", quantity: 2, quantityUnit: "kg", lineTotal: 50 }],
            },
          ]),
      },
    },
    async () => {
      const { statusCode, body } = await call(controller.getSalesMap, {
        query: { from: "2026-03-01", to: "2026-03-31" },
      });
      assert.equal(statusCode, 200);
      const byName = Object.fromEntries(body.places.map((p) => [p.name, p]));
      assert.equal(byName.Colombo.revenue, 2000);
      assert.equal(byName.Colombo.entries[0].customer, "Ana Perera");
      assert.equal(byName.Kandy.orders, 1);
      // An export invoice goes to its country, even though "Kandy" appears in the street.
      assert.equal(byName.Canada.revenue, 15000);
      assert.equal(byName.Canada.kind, "country");
      assert.equal(body.unmatchedCount, 1);
      assert.equal(body.unmatched[0].address, "Somewhere we can't place");
      assert.equal(body.totals.located, 3);
    },
  );
});
