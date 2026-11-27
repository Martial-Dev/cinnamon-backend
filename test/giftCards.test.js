const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const test = require("node:test");
const GiftCard = require("../models/GiftCard");
const GiftCardSkin = require("../models/GiftCardSkin");
const User = require("../models/User");
const service = require("../services/giftCardService");
const controller = require("../controllers/giftCardController");
const giftCardRoutes = require("../routes/giftCards");

const query = (result) => {
  const chain = {
    select: () => chain,
    sort: () => chain,
    skip: () => chain,
    limit: () => chain,
    lean: async () => result,
  };
  return chain;
};

const stub = async (target, methods, callback) => {
  const originals = Object.fromEntries(Object.keys(methods).map((k) => [k, target[k]]));
  Object.assign(target, methods);
  try {
    await callback();
  } finally {
    Object.assign(target, originals);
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
  await handler({ query: {}, params: {}, body: {}, ...req }, res);
  return { statusCode, body };
};

test("codes are 12 unambiguous characters and survive sloppy typing", () => {
  const seen = new Set();
  for (let i = 0; i < 2000; i += 1) {
    const code = service.generateCode();
    assert.match(code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{12}$/);
    seen.add(code);
  }
  assert.equal(seen.size, 2000);
  assert.equal(service.normalizeCode(" abcd-efgh hjkm "), "ABCDEFGHHJKM");
  assert.equal(service.formatCode("ABCDEFGHJKMN"), "ABCD-EFGH-JKMN");
  assert.equal(service.maskCode("ABCDEFGHJKMN"), "••••-••••-JKMN");
});

test("design uploads are checked by content, not by the claimed type", () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const jpeg = Buffer.from("ffd8ffe000104a464946000101000001", "hex");
  const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]);
  assert.equal(service.detectImageType(png), "image/png");
  assert.equal(service.detectImageType(jpeg), "image/jpeg");
  assert.equal(service.detectImageType(webp), "image/webp");
  assert.equal(service.detectImageType(Buffer.from("<svg onload=alert(1)>")), null);
});

test("expired active cards report as expired", () => {
  assert.equal(GiftCard.effectiveStatus({ status: "active", expiresAt: "2000-01-01" }), "expired");
  assert.equal(GiftCard.effectiveStatus({ status: "active" }), "active");
  assert.equal(GiftCard.effectiveStatus({ status: "void", expiresAt: "2000-01-01" }), "void");
});

test("gift card admin routes reject anonymous users and customers", async () => {
  process.env.JWT_SECRET = "gift-card-test-secret";
  const app = express();
  app.use(express.json());
  app.use("/api/gift-cards", giftCardRoutes);
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/gift-cards`;
  const customer = jwt.sign({ userId: "u1", role: "user" }, process.env.JWT_SECRET);
  try {
    for (const [method, path] of [
      ["GET", "/admin/cards"],
      ["POST", "/admin/cards"],
      ["GET", "/admin/summary"],
      ["GET", "/admin/skins"],
      ["POST", "/admin/skins"],
      ["DELETE", "/admin/skins/000000000000000000000000"],
    ]) {
      assert.equal((await fetch(base + path, { method })).status, 401, path);
      const asCustomer = await fetch(base + path, {
        method,
        headers: { Authorization: `Bearer ${customer}` },
      });
      assert.equal(asCustomer.status, 403, path);
    }
    assert.equal((await fetch(`${base}/mine`)).status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("customers see cards linked to their account, never matched by email", async () => {
  const userId = "6ac4d096b665641acd97437e";
  let cardFilter;
  await stub(
    GiftCard,
    {
      find: (filter) => {
        cardFilter = filter;
        return query([
          {
            _id: "c1",
            code: "ABCDEFGHJKMN",
            initialValue: 5000,
            balance: 5000,
            currency: "LKR",
            status: "active",
            recipientUserId: userId,
            internalNote: "corporate order",
            batchLabel: "ACME",
          },
          {
            _id: "c2",
            code: "PQRSTUVWXYZ2",
            initialValue: 2500,
            balance: 2500,
            currency: "LKR",
            status: "pending",
            source: "purchase",
            purchase: { userId, invoiceId: "GC-1", proofUrl: "https://slip" },
          },
        ]);
      },
    },
    () =>
      stub(GiftCardSkin, { findOne: () => query(null), find: () => query([]) }, async () => {
        const { body } = await call(controller.listMine, { userData: { userId } });
        assert.deepEqual(cardFilter.$or, [
          { recipientUserId: userId },
          { "purchase.userId": userId },
        ]);
        assert.equal(JSON.stringify(cardFilter).includes("recipientEmail"), false);
        assert.equal(body[0].code, "ABCD-EFGH-JKMN");
        assert.equal(body[0].relation, "received");
        assert.equal(body[0].internalNote, undefined);
        // An unpaid card bought for someone else: listed, but its code stays hidden.
        assert.equal(body[1].relation, "bought");
        assert.equal(body[1].code, "••••-••••-XYZ2");
        assert.equal(body[1].purchase.proofUrl, undefined);
      }),
  );
});

test("a customer purchase is priced on the server and limited to shop designs", async () => {
  const purchases = require("../controllers/giftCardPurchaseController");
  let created;
  let skinFilter;
  await stub(
    GiftCardSkin,
    {
      findOne: (filter) => {
        skinFilter = filter;
        return query({ _id: "6ac4d096b665641acd974300" });
      },
    },
    () =>
      stub(User, { findOne: () => query(null) }, () =>
        stub(
          GiftCard,
          {
            countDocuments: async () => 0,
            create: async (doc) => {
              created = doc;
              return { ...doc, _id: "new", createdAt: new Date() };
            },
          },
          async () => {
            const tooSmall = await call(purchases.createPurchase, {
              body: { value: 10, skinId: "6ac4d096b665641acd974300" },
              userData: { userId: "u1" },
            });
            assert.equal(tooSmall.statusCode, 400);

            const { statusCode, body } = await call(purchases.createPurchase, {
              body: { value: 5000, skinId: "6ac4d096b665641acd974300", status: "active", balance: 999999 },
              userData: { userId: "u1" },
            });
            assert.equal(statusCode, 201);
            assert.deepEqual(skinFilter, {
              _id: "6ac4d096b665641acd974300",
              active: true,
              customerSelectable: true,
            });
            assert.equal(created.status, "pending");
            assert.equal(created.balance, 5000);
            assert.equal(created.purchase.amount, 5000);
            assert.match(created.purchase.invoiceId, /^GC-/);
            assert.match(body.code, /^••••-••••-/);
          },
        ),
      ),
  );
});

test("the signed Payable webhook activates a gift card; a forged one doesn't", async () => {
  const crypto = require("crypto");
  const ledger = require("../services/giftCardLedger");
  Object.assign(process.env, {
    PAYABLE_MERCHANT_KEY: "MKEY",
    PAYABLE_MERCHANT_TOKEN: "MTOKEN",
    PAYABLE_API_BASE: "https://sandbox.example",
  });
  const sha = (v) => crypto.createHash("sha512").update(v).digest("hex").toUpperCase();
  const fields = {
    merchantKey: "MKEY",
    payableOrderId: "P1",
    payableTransactionId: "T1",
    payableAmount: "5000.00",
    payableCurrency: "LKR",
    invoiceNo: "GC-ABC-123",
    statusCode: 1,
    statusMessage: "SUCCESS",
  };
  const checkValue = sha(
    `MKEY|P1|T1|5000.00|LKR|GC-ABC-123|1|${sha("MTOKEN")}`,
  );
  const calls = [];
  await stub(ledger, { activatePurchase: async (args) => calls.push(args) || { activated: true } }, async () => {
    const app = express();
    app.use(express.json());
    app.use("/api/payments", require("../routes/payments"));
    const server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/payments/webhook`;
    const send = (body) =>
      fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    try {
      assert.equal((await send({ ...fields, checkValue: "FORGED" })).status, 403);
      assert.equal(calls.length, 0);
      assert.equal((await send({ ...fields, checkValue })).status, 200);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].invoiceId, "GC-ABC-123");
      assert.equal(calls[0].amount, "5000.00");
      assert.equal(calls[0].currency, "LKR");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test("balance check masks the code and hides void balances", async () => {
  await stub(
    GiftCard,
    {
      findOne: () =>
        query({ code: "ABCDEFGHJKMN", balance: 3000, initialValue: 5000, currency: "LKR", status: "void" }),
    },
    async () => {
      const { statusCode, body } = await call(controller.checkBalance, {
        params: { code: "abcd-efgh-jkmn" },
      });
      assert.equal(statusCode, 200);
      assert.equal(body.code, "••••-••••-JKMN");
      assert.equal(body.balance, 0);
      assert.equal(body.status, "void");
      assert.equal(body.recipientEmail, undefined);
    },
  );
  const short = await call(controller.checkBalance, { params: { code: "ABC" } });
  assert.equal(short.statusCode, 404);
});

test("bulk cards can't carry one person's details", async () => {
  const { statusCode, body } = await call(controller.createCards, {
    body: { quantity: 10, value: 5000, recipientEmail: "ana@example.com" },
    userData: { userId: "admin" },
  });
  assert.equal(statusCode, 400);
  assert.match(body.message, /single card/);
});

test("built-in designs are added once and never take over an admin's default", async () => {
  const { seedBuiltInSkins } = require("../services/giftCardSkinSeed");
  const created = [];
  await stub(
    GiftCardSkin,
    {
      find: () => query([{ builtInKey: "festive-spice" }]), // already seeded (maybe archived)
      exists: async () => ({ _id: "admin-default" }),
      create: async (doc) => created.push(doc),
    },
    async () => {
      const names = await seedBuiltInSkins();
      assert.deepEqual(names, ["Classic Cinnamon", "Ceylon Botanical"]);
      assert.ok(created.every((d) => d.customerSelectable && d.active && d.image.length > 1000));
      assert.ok(created.every((d) => d.isDefault === false));
    },
  );
});
