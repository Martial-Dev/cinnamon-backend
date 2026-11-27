const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const test = require("node:test");

// The order routes load the mailer, which needs SMTP settings.
Object.assign(process.env, {
  SMTP_HOST: "127.0.0.1",
  SMTP_PORT: "2525",
  SMTP_USER: "test",
  SMTP_PASS: "test",
  JWT_SECRET: "gift-card-checkout-secret",
});

const GiftCard = require("../models/GiftCard");
const Order = require("../models/Oder");
const Product = require("../models/Product");
const User = require("../models/User");
const ledger = require("../services/giftCardLedger");
const transporter = require("../utils/mailer");
const Cart = require("../models/Cart");
const orderRoutes = require("../routes/order");
const checkAuth = require("../middleware/check-auth");

const CARD_ID = new mongoose.Types.ObjectId();
const ORDER_ID = new mongoose.Types.ObjectId();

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

const activeCard = (overrides = {}) => ({
  _id: CARD_ID,
  code: "ABCDEFGHJKMN",
  status: "active",
  balance: 3000,
  initialValue: 5000,
  currency: "LKR",
  redemptions: [],
  ...overrides,
});

// ---- Ledger -------------------------------------------------------------------

test("redeem takes the smaller of balance and amount due, conditionally", async () => {
  let filter;
  let update;
  await stub(
    GiftCard,
    {
      findOne: () => lean(activeCard()),
      findOneAndUpdate: (f, u) => {
        filter = f;
        update = u;
        return lean(activeCard({ balance: 0 }));
      },
      updateOne: async () => ({ modifiedCount: 1 }),
    },
    async () => {
      const result = await ledger.redeem({ code: "abcd-efgh-jkmn", maxAmount: 4500, orderId: ORDER_ID });
      assert.equal(result.amount, 3000);
      // Only succeeds if the balance still covers it at write time.
      assert.deepEqual(filter.balance, { $gte: 3000 });
      assert.equal(filter.status, "active");
      assert.deepEqual(update.$inc, { balance: -3000 });
    },
  );
});

test("redeem retries when another checkout spent from the card first", async () => {
  let reads = 0;
  let writes = 0;
  await stub(
    GiftCard,
    {
      findOne: () => lean(activeCard({ balance: reads++ === 0 ? 3000 : 1000 })),
      findOneAndUpdate: () => lean(writes++ === 0 ? null : activeCard({ balance: 0 })),
      updateOne: async () => ({ modifiedCount: 1 }),
    },
    async () => {
      const result = await ledger.redeem({ code: "ABCDEFGHJKMN", maxAmount: 2000, orderId: ORDER_ID });
      assert.equal(result.amount, 1000);
      assert.equal(writes, 2);
    },
  );
});

test("unusable cards can't pay", async () => {
  for (const [card, pattern] of [
    [activeCard({ status: "pending" }), /waiting for its payment/],
    [activeCard({ expiresAt: "2001-01-01" }), /expired/],
    [activeCard({ status: "void" }), /no longer valid/],
    [activeCard({ balance: 0, status: "redeemed" }), /no balance/],
  ]) {
    await stub(GiftCard, { findOne: () => lean(card) }, async () => {
      await assert.rejects(ledger.redeem({ code: "ABCDEFGHJKMN", maxAmount: 100, orderId: ORDER_ID }), pattern);
    });
  }
});

test("refunds return each order's spend once and reactivate a used-up card", async () => {
  const at = new Date("2026-11-01");
  const updates = [];
  await stub(
    GiftCard,
    {
      find: () => lean([activeCard({ status: "redeemed", balance: 0, redemptions: [{ orderId: ORDER_ID, amount: 3000, at }] })]),
      updateOne: async (filter, update) => {
        updates.push({ filter, update });
        return { modifiedCount: 1 };
      },
    },
    async () => {
      const refunded = await ledger.refundOrder(ORDER_ID);
      assert.equal(refunded, 3000);
      assert.deepEqual(updates[0].update.$inc, { balance: 3000 });
      // Matches only a redemption that hasn't been refunded, so a second call is a no-op.
      assert.equal(updates[0].filter.redemptions.$elemMatch.refundedAt, null);
      assert.deepEqual(updates[1].update, { $set: { status: "active" } });
    },
  );
});

test("a purchase only activates for the exact price and currency", async () => {
  const pending = activeCard({
    status: "pending",
    source: "purchase",
    balance: 5000,
    purchase: { amount: 5000, invoiceId: "GC-1" },
  });
  let activated = 0;
  await stub(
    GiftCard,
    {
      findOne: () => lean(pending),
      findOneAndUpdate: () => {
        activated += 1;
        return lean({ ...pending, status: "active" });
      },
    },
    async () => {
      await assert.rejects(ledger.activatePurchase({ invoiceId: "GC-1", amount: "50.00", currency: "LKR" }), /doesn't match/);
      await assert.rejects(ledger.activatePurchase({ invoiceId: "GC-1", amount: "5000.00", currency: "USD" }), /priced in LKR/);
      assert.equal(activated, 0);
      const ok = await ledger.activatePurchase({ invoiceId: "GC-1", amount: "5000.00", currency: "LKR" });
      assert.equal(ok.activated, true);
    },
  );
});

// ---- Orders -------------------------------------------------------------------

const PRODUCT_ID = new mongoose.Types.ObjectId();
const USER_ID = new mongoose.Types.ObjectId();
const token = (role = "user", userId = USER_ID) => jwt.sign({ userId: String(userId), role }, process.env.JWT_SECRET);

const withOrderApi = async (callback) => {
  const app = express();
  app.use(express.json());
  app.use("/api/orders", checkAuth, orderRoutes);
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    await callback(`http://127.0.0.1:${server.address().port}/api/orders`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
};

const post = (url, body) =>
  fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token()}` },
    body: JSON.stringify(body),
  });

const orderStubs = (saved) => ({
  product: {
    find: () => lean([{ _id: PRODUCT_ID, productName: "Alba 100g", price: 1500 }]),
    findByIdAndUpdate: async () => ({}),
  },
  user: { findById: async () => ({ _id: USER_ID, address: "Colombo", email: "a@b.c", firstName: "A", lastName: "B" }) },
  orderProto: {
    save: async function save() {
      saved.push(this.toObject());
      return this;
    },
  },
});

test("checkout prices come from the catalogue and a covering gift card pays it all", async () => {
  const saved = [];
  const stubs = orderStubs(saved);
  await stub(Cart, { updateOne: async () => ({}) }, () => stub(transporter, { sendMail: async () => ({}) }, () =>
    stub(Product, stubs.product, () =>
      stub(User, stubs.user, () =>
        stub(Order.prototype, stubs.orderProto, () =>
          stub(ledger, { redeem: async ({ maxAmount }) => ({ amount: maxAmount, card: activeCard() }) }, () =>
            withOrderApi(async (url) => {
              const response = await post(url, {
                items: [{ product: String(PRODUCT_ID), quantity: 2, price: 1 }],
                total: 2,
                paymentMethod: "online",
                paymentStatus: "Paid",
                giftCardCode: "ABCD-EFGH-JKMN",
              });
              assert.equal(response.status, 201);
              const order = saved[0];
              assert.equal(order.total, 3000); // 2 × 1500, not the 1 the browser sent
              assert.equal(order.items[0].price, 1500);
              assert.equal(order.giftCard.amount, 3000);
              assert.equal(order.giftCard.code, "••••-••••-JKMN");
              assert.equal(order.amountDue, 0);
              assert.equal(order.paymentMethod, "gift_card");
              assert.equal(order.paymentStatus, "Paid");
              assert.match(order.paymentNote, /catalogue prices total 3000/);
            }),
          ),
        ),
      ),
    ),
  ));
});

test("an online order is held for review if the card covered less than checkout expected", async () => {
  const saved = [];
  const stubs = orderStubs(saved);
  await stub(Cart, { updateOne: async () => ({}) }, () => stub(transporter, { sendMail: async () => ({}) }, () =>
    stub(Product, stubs.product, () =>
      stub(User, stubs.user, () =>
        stub(Order.prototype, stubs.orderProto, () =>
          stub(ledger, { redeem: async () => ({ amount: 500, card: activeCard() }) }, () =>
            withOrderApi(async (url) => {
              await post(url, {
                items: [{ product: String(PRODUCT_ID), quantity: 2 }],
                paymentMethod: "online",
                paymentStatus: "Paid",
                giftCardCode: "ABCDEFGHJKMN",
                giftCardAmount: 1000,
              });
              assert.equal(saved[0].paymentStatus, "Pending");
              assert.equal(saved[0].amountDue, 2500);
              assert.match(saved[0].paymentNote, /500 still to collect/);
            }),
          ),
        ),
      ),
    ),
  ));
});

test("customers can't list, edit or read other people's orders", async () => {
  const otherOrder = { _id: ORDER_ID, user: new mongoose.Types.ObjectId(), status: "Pending" };
  await stub(
    Order,
    {
      findById: () => ({ populate: () => ({ populate: async () => ({ ...otherOrder, toObject: () => otherOrder }) }), then: (r) => r(otherOrder) }),
    },
    () =>
      withOrderApi(async (url) => {
        const auth = { Authorization: `Bearer ${token()}` };
        assert.equal((await fetch(url, { headers: auth })).status, 403);
        const put = await fetch(`${url}/${ORDER_ID}`, {
          method: "PUT",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify({ paymentStatus: "Paid" }),
        });
        assert.equal(put.status, 403);
        assert.equal((await fetch(`${url}/${ORDER_ID}`, { headers: auth })).status, 404);
        assert.equal((await fetch(`${url}/${ORDER_ID}`, { method: "DELETE", headers: auth })).status, 404);
      }),
  );
});
