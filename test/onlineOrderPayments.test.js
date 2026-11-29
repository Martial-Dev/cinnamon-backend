const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const test = require("node:test");

Object.assign(process.env, {
  SMTP_HOST: "127.0.0.1",
  SMTP_PORT: "2525",
  SMTP_USER: "test",
  SMTP_PASS: "test",
  JWT_SECRET: "online-order-secret",
  PAYABLE_DEFAULT_TEST_MODE: "true",
  PAYABLE_MERCHANT_KEY_TEST: "MERCHANTKEY",
  PAYABLE_MERCHANT_TOKEN_TEST: "MERCHANTTOKEN",
  PAYABLE_TEST_API_BASE: "https://sandbox.example",
  PAYABLE_NOTIFY_URL: "https://api.example/api/payments/webhook",
});

const Order = require("../models/Oder");
const Product = require("../models/Product");
const User = require("../models/User");
const Cart = require("../models/Cart");
const ledger = require("../services/giftCardLedger");
const transporter = require("../utils/mailer");
const orderPayments = require("../services/orderPayments");
const orderRoutes = require("../routes/order");
const paymentRoutes = require("../routes/payments");
const checkAuth = require("../middleware/check-auth");

const PRODUCT_ID = new mongoose.Types.ObjectId();
const OTHER_PRODUCT_ID = new mongoose.Types.ObjectId();
const USER_ID = new mongoose.Types.ObjectId();
const CARD_ID = new mongoose.Types.ObjectId();
const user = { _id: USER_ID, address: "Colombo", email: "a@b.c", firstName: "A", lastName: "B" };
const token = jwt.sign({ userId: String(USER_ID), role: "user" }, process.env.JWT_SECRET);

const lean = (value) => ({ lean: async () => value, select: () => lean(value) });

const stub = async (target, methods, callback) => {
  const originals = Object.fromEntries(Object.keys(methods).map((k) => [k, target[k]]));
  Object.assign(target, methods);
  try {
    return await callback();
  } finally {
    Object.assign(target, originals);
  }
};

/** Applies several [target, methods] stubs around one callback. */
const stubAll = (pairs, callback) =>
  pairs.reduceRight((next, [target, methods]) => () => stub(target, methods, next), callback)();

const withApi = async (mount, callback) => {
  const app = express();
  app.use(express.json());
  mount(app);
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    await callback(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
};

const post = (url, body, headers = {}) =>
  fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...headers },
    body: JSON.stringify(body),
  });

const catalogue = {
  find: () => lean([{ _id: PRODUCT_ID, productName: "Alba 100g", price: 1500 }]),
};

// ---- Creating orders ---------------------------------------------------------

test("the browser can't create an online order that says it's paid", async () => {
  const saved = [];
  await stubAll(
    [
      [User, { findById: async () => user }],
      [Product, catalogue],
      [Order.prototype, { save: async function save() { saved.push(this); return this; } }],
    ],
    () =>
      withApi((app) => app.use("/api/orders", checkAuth, orderRoutes), async (base) => {
        const response = await post(`${base}/api/orders`, {
          items: [{ product: String(PRODUCT_ID), quantity: 1 }],
          paymentMethod: "online",
          paymentStatus: "Paid",
          transactionId: "made-up",
        });
        assert.equal(response.status, 400);
        assert.equal(saved.length, 0);
      }),
  );
});

test("checkout creates an unpaid order and asks Payable for exactly what's due", async () => {
  const saved = [];
  await stubAll(
    [
      [User, { findById: () => lean(user) }],
      [Product, catalogue],
      [Order, { find: () => lean([]) }],
      [Order.prototype, { save: async function save() { saved.push(this.toObject()); return this; } }],
      [ledger, { redeem: async () => ({ amount: 1000, card: { _id: CARD_ID, code: "ABCDEFGHJKMN" } }) }],
    ],
    () =>
      withApi((app) => app.use("/api/orders", checkAuth, orderRoutes), async (base) => {
        const response = await post(`${base}/api/orders/checkout`, {
          // The browser's price and status are ignored.
          items: [{ product: String(PRODUCT_ID), quantity: 2, price: 1 }],
          paymentStatus: "Paid",
          giftCardCode: "ABCD-EFGH-JKMN",
          returnUrl: "https://shop.example/payment-success",
        });
        assert.equal(response.status, 201);
        const body = await response.json();
        const order = saved[0];

        assert.equal(order.paymentMethod, "online");
        assert.equal(order.paymentStatus, "Not Paid");
        assert.equal(order.total, 3000);
        assert.equal(order.amountDue, 2000);
        assert.equal(order.invoiceId, `ORD-${order._id}`);
        assert.equal(order.items[0].productName, "Alba 100g");

        assert.equal(body.orderId, String(order._id));
        assert.equal(body.payment.invoiceId, order.invoiceId);
        assert.equal(body.payment.amount, "2000.00");
        assert.equal(body.payment.notifyUrl, process.env.PAYABLE_NOTIFY_URL);
        assert.equal(body.payment.returnUrl, `https://shop.example/payment-success?order=${order._id}`);
      }),
  );
});

// ---- Confirming payment --------------------------------------------------------

const unpaidOrder = (overrides = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  user: USER_ID,
  invoiceId: "ORD-1",
  paymentMethod: "online",
  paymentStatus: "Not Paid",
  status: "Pending",
  total: 3000,
  amountDue: 3000,
  items: [{ product: PRODUCT_ID, productName: "Alba 100g", quantity: 2, price: 1500 }],
  ...overrides,
});

const confirmHarness = async (order, callback) => {
  const calls = { updates: [], stock: [], carts: 0, emails: 0 };
  let paid = false;
  await stubAll(
    [
      [Order, {
        findOne: async () => order,
        findOneAndUpdate: async (filter, update) => {
          calls.updates.push({ filter, update });
          if (paid) return null; // the conditional update only wins once
          paid = true;
          return { ...order, ...update.$set };
        },
      }],
      [Product, { findByIdAndUpdate: async (id, update) => calls.stock.push([String(id), update.$inc.quantity]) }],
      [Cart, { updateOne: async () => { calls.carts += 1; } }],
      [User, { findById: () => lean(user) }],
      [transporter, { sendMail: async () => { calls.emails += 1; } }],
    ],
    () => callback(calls),
  );
};

test("a matching signed payment marks the order paid and fulfils it once", async () => {
  await confirmHarness(unpaidOrder(), async (calls) => {
    const notice = { invoiceId: "ORD-1", amount: "3000.00", currency: "LKR", transactionId: "T1", payableOrderId: "P1" };
    const first = await orderPayments.confirmOnlinePayment(notice);
    assert.equal(first.confirmed, true);
    assert.equal(calls.updates[0].update.$set.paymentStatus, "Paid");
    assert.equal(calls.updates[0].update.$set.payableTransactionId, "T1");
    assert.deepEqual(calls.stock, [[String(PRODUCT_ID), -2]]);
    assert.equal(calls.carts, 1);
    assert.equal(calls.emails, 1);

    // Payable retries the notification: nothing happens twice.
    const second = await orderPayments.confirmOnlinePayment(notice);
    assert.equal(second.alreadyPaid, true);
    assert.equal(calls.stock.length, 1);
    assert.equal(calls.emails, 1);
  });
});

test("a payment for the wrong amount is held for an admin to check", async () => {
  await confirmHarness(unpaidOrder(), async (calls) => {
    const result = await orderPayments.confirmOnlinePayment({
      invoiceId: "ORD-1",
      amount: "10.00",
      currency: "LKR",
      transactionId: "T2",
    });
    assert.equal(result.confirmed, false);
    const set = calls.updates[0].update.$set;
    assert.equal(set.paymentStatus, "Pending");
    assert.match(set.paymentNote, /LKR 10 but 3000 was due/);
  });
});

test("a payment for an unknown invoice changes nothing", async () => {
  await stub(Order, { findOne: async () => null, findOneAndUpdate: async () => assert.fail("no update") }, async () => {
    const result = await orderPayments.confirmOnlinePayment({ invoiceId: "ORD-nope", amount: "1", currency: "LKR" });
    assert.equal(result.found, false);
  });
});

test("cancelling an unpaid order gives the gift card money back", async () => {
  let refunded = null;
  let filter;
  await stubAll(
    [
      [Order, { findOneAndUpdate: async (f) => { filter = f; return { _id: "O1", giftCard: { amount: 1000 } }; } }],
      [ledger, { refundOrder: async (id) => { refunded = id; } }],
    ],
    async () => {
      assert.equal(await orderPayments.cancelUnpaidOrder("O1", "left"), true);
      assert.equal(refunded, "O1");
      // Only unpaid online orders can be cancelled this way.
      assert.equal(filter.paymentStatus, "Not Paid");
      assert.equal(filter.paymentMethod, "online");
    },
  );
});

// ---- Webhooks ------------------------------------------------------------------

const sha = (value) => crypto.createHash("sha512").update(String(value), "utf8").digest("hex").toUpperCase();

const notification = (overrides = {}) => {
  const n = {
    merchantKey: "MERCHANTKEY",
    payableOrderId: "P1",
    payableTransactionId: "T1",
    payableAmount: "3000.00",
    payableCurrency: "LKR",
    invoiceNo: "ORD-1",
    statusCode: 1,
    statusMessage: "SUCCESS",
    ...overrides,
  };
  n.checkValue = sha(
    `${n.merchantKey}|${n.payableOrderId}|${n.payableTransactionId}|${n.payableAmount}|${n.payableCurrency}|${n.invoiceNo}|${n.statusCode}|${sha("MERCHANTTOKEN")}`,
  );
  return n;
};

test("only a correctly signed notification confirms an order payment", async () => {
  const confirmed = [];
  await stub(orderPayments, { confirmOnlinePayment: async (args) => { confirmed.push(args); return { confirmed: true }; } }, () =>
    withApi((app) => app.use("/api/payments", paymentRoutes), async (base) => {
      const forged = { ...notification(), checkValue: "FORGED" };
      assert.equal((await post(`${base}/api/payments/webhook`, forged)).status, 403);
      assert.equal(confirmed.length, 0);

      assert.equal((await post(`${base}/api/payments/webhook`, notification())).status, 200);
      assert.equal(confirmed.length, 1);
      assert.equal(confirmed[0].invoiceId, "ORD-1");
      assert.equal(confirmed[0].amount, "3000.00");

      // A failed payment doesn't confirm anything.
      await post(`${base}/api/payments/webhook`, notification({ statusCode: 2, statusMessage: "FAILED" }));
      assert.equal(confirmed.length, 1);
    }),
  );
});

test("the old unsigned notify address no longer changes orders", async () => {
  const orderWebhook = require("../routes/order_webhook");
  await stub(Order, { findOne: async () => assert.fail("must not read orders"), findOneAndUpdate: async () => assert.fail("must not update") }, () =>
    withApi((app) => app.use("/api/orders", orderWebhook), async (base) => {
      const response = await post(`${base}/api/orders/payment-notify`, {
        payableTransactionId: "T1",
        statusMessage: "SUCCESS",
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).processed, false);
    }),
  );
});
