const express = require("express");
const router = express.Router();
const Order = require("../models/Oder");
const checkAuth = require("../middleware/check-auth");
const User = require("../models/User");
const mongoose = require("mongoose");
const requireAdmin = require("../middleware/require-admin");
const giftCardLedger = require("../services/giftCardLedger");
const { maskCode } = require("../services/giftCardService");
// Loaded on first use so the order routes work (and test) without Firebase
// credentials. utils/firebase exports the function itself (there is no .default).
const uploadImageToFirebase = (...args) => {
  const firebaseUpload = require("../utils/firebase");
  return (firebaseUpload.default || firebaseUpload)(...args);
};
const upload = require("../middleware/Multer");
const orderPayments = require("../services/orderPayments");

router.post(
  "/",
  checkAuth,
  upload.fields([
    { name: "proofImage", maxCount: 1 },
    { name: "proofPdf", maxCount: 1 },
  ]),
  async (req, res) => {
    try {
      const userId = req.userData.userId;
      const user = await User.findById(userId);
      if (!user || !user.address) {
        return res
          .status(400)
          .json({ error: "User or shipping address not found." });
      }

      // Card payments create their order first (POST /checkout) and are only
      // marked paid by Payable's signed notification. Never trust a browser
      // that says it has paid.
      const paymentMethod = req.body.paymentMethod || "bank_transfer";
      if (!["bank_transfer", "gift_card"].includes(paymentMethod)) {
        return res
          .status(400)
          .json({ error: "Online payments start from checkout. Please try again." });
      }

      // Prices come from the product catalogue, not from the browser.
      let items;
      let serverTotal;
      try {
        ({ items, total: serverTotal } = await orderPayments.priceItems(req.body.items));
      } catch (itemError) {
        return res.status(itemError.status || 400).json({ error: itemError.message });
      }
      const clientTotal = Number(req.body.total);
      const giftCardCode = String(req.body.giftCardCode || "").trim();

      // Upload proof image or PDF if provided
      let proofImageUrl = "";
      let proofPdfUrl = "";
      let file = null;
      if (req.files && req.files.proofImage && req.files.proofImage[0]) {
        file = req.files.proofImage[0];
      } else if (req.files && req.files.proofPdf && req.files.proofPdf[0]) {
        file = req.files.proofPdf[0];
      }
      if (file) {
        proofImageUrl = await uploadImageToFirebase(
          file.buffer,
          file.originalname,
          "order-proofs",
        );
        // If it's a PDF, store also in proofPdfUrl
        if ((file.originalname || "").toLowerCase().endsWith(".pdf")) {
          proofPdfUrl = proofImageUrl;
        }
      }

      const orderData = {
        _id: new mongoose.Types.ObjectId(),
        user: userId,
        items,
        total: serverTotal,
        shippingAddress: user.address,
        proofImageUrl,
        proofPdfUrl,
        paymentMethod,
        // Bank transfers wait for an admin to check the slip.
        paymentStatus: "Pending",
        status: "Pending",
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const notes = [];
      if (Number.isFinite(clientTotal) && Math.abs(clientTotal - serverTotal) > 0.01) {
        notes.push(`Checkout showed ${clientTotal} but catalogue prices total ${serverTotal}.`);
      }

      // Gift card: taken from the card's balance in one atomic step.
      let giftCardApplied = 0;
      if (giftCardCode) {
        try {
          const { amount, card } = await giftCardLedger.redeem({
            code: giftCardCode,
            maxAmount: serverTotal,
            orderId: orderData._id,
          });
          giftCardApplied = amount;
          orderData.giftCard = { cardId: card._id, code: maskCode(card.code), amount };
        } catch (cardError) {
          return res.status(cardError.status || 400).json({ error: cardError.message });
        }
      } else if (paymentMethod === "gift_card") {
        return res.status(400).json({ error: "Enter your gift card code." });
      }
      orderData.amountDue = Math.round((serverTotal - giftCardApplied) * 100) / 100;

      if (giftCardApplied > 0 && orderData.amountDue <= 0) {
        // Fully paid by gift card: no other payment involved.
        orderData.paymentMethod = "gift_card";
        orderData.paymentStatus = "Paid";
        orderData.paymentConfirmedAt = new Date();
        orderData.proofImageUrl = "";
        orderData.proofPdfUrl = "";
      } else if (paymentMethod === "gift_card") {
        // Checkout expected the card to cover everything, but it didn't.
        notes.push(`Gift card didn't cover the full total; ${orderData.amountDue} still due.`);
      }
      if (notes.length) orderData.paymentNote = notes.join(" ");

      // Create and save order; give the gift card money back if that fails.
      const order = new Order(orderData);
      let savedOrder;
      try {
        savedOrder = await order.save();
      } catch (saveError) {
        if (giftCardApplied > 0) await giftCardLedger.refundOrder(orderData._id);
        throw saveError;
      }

      // The order (and any gift card payment) is saved. Email and housekeeping
      // must not turn that into an error, or the customer may retry and pay twice.
      await orderPayments.sendOrderEmail(savedOrder, user);
      await orderPayments.applyStockAndCart(savedOrder);

      res.status(201).json(savedOrder);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  },
);

/**
 * Card payment, step 1: create the order (Not Paid) and return the Payable
 * payment for exactly the amount still due. Payable's signed notification to
 * /api/payments/webhook marks it Paid (step 2).
 */
router.post("/checkout", checkAuth, async (req, res) => {
  try {
    const { payable } = require("./payments");
    const config = payable.getPayableConfig(req.body?.testMode);
    if (!config.valid) {
      return res.status(503).json({ error: "Online payment isn't available right now. Please pay by bank transfer." });
    }
    const notifyUrl = payable.signedNotifyUrl();
    if (!payable.isHttpsUrl(notifyUrl)) {
      console.error("Online checkout: set PAYABLE_NOTIFY_URL (https .../api/payments/webhook)");
      return res.status(503).json({ error: "Online payment isn't available right now. Please pay by bank transfer." });
    }

    await orderPayments.expireStaleUnpaidOrders().catch((e) => console.error("Expiring unpaid orders:", e.message));

    const { order, user } = await orderPayments.createUnpaidOnlineOrder({
      userId: req.userData.userId,
      rawItems: req.body?.items,
      giftCardCode: req.body?.giftCardCode,
    });

    const base = payable.isHttpsUrl(req.body?.returnUrl)
      ? req.body.returnUrl
      : process.env.PAYMENT_RETURN_URL || "";
    const returnUrl = base ? `${base}${base.includes("?") ? "&" : "?"}order=${order._id}` : "";
    const amount = Number(order.amountDue).toFixed(2);
    const currencyCode = "LKR";

    res.status(201).json({
      orderId: order._id,
      invoiceId: order.invoiceId,
      amountDue: order.amountDue,
      sdkUrl: payable.getSdkScriptUrl(config.testMode),
      testMode: config.testMode,
      payment: {
        notifyUrl,
        returnUrl,
        merchantKey: config.merchantKey,
        checkValue: payable.getCheckValue({
          merchantKey: config.merchantKey,
          merchantToken: config.merchantToken,
          invoiceId: order.invoiceId,
          amount,
          currencyCode,
        }),
        invoiceId: order.invoiceId,
        orderDescription: payable.sanitizeOrderDescription(
          order.items.map((i) => `${i.quantity} x ${i.productName}`).join(", "),
        ),
        amount,
        currencyCode,
        paymentType: "1",
        customerFirstName: user.firstName || "Customer",
        customerLastName: user.lastName || "Customer",
        customerEmail: user.email,
        customerMobilePhone: user.contactNo || "0000000000",
        billingAddressStreet: user.address,
        billingAddressCity: "Colombo",
        billingAddressCountry: "LKA",
        ...(user.postalCode ? { billingAddressPostcodeZip: user.postalCode } : {}),
      },
    });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error("Online checkout failed:", err);
    res.status(status).json({ error: status < 500 ? err.message : "Couldn't start the payment. Please try again." });
  }
});

/** The customer left the payment window: cancel their unpaid card order. */
router.post("/:id/cancel", checkAuth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: "Order not found" });
    }
    const order = await Order.findById(req.params.id).select("user paymentStatus status").lean();
    if (!order || String(order.user) !== String(req.userData.userId)) {
      return res.status(404).json({ message: "Order not found" });
    }
    const cancelled = await orderPayments.cancelUnpaidOrder(order._id, "Customer left the payment page.");
    res.json({ cancelled });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get all orders (admin)
router.get("/", requireAdmin, async (req, res) => {
  try {
    const orders = await Order.find()
      .populate("user", "-password")
      .populate("items.product");
    res.json(orders);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get all orders for the authenticated user (userId from header/middleware)
router.get("/user", checkAuth, async (req, res) => {
  try {
    const userId = req.userData.userId; // set by checkAuth middleware
    const orders = await Order.find({ user: userId })
      .populate("user", "-password")
      .populate("items.product");
    // Optionally transform items to include productName as in your other GET
    const ordersWithNames = orders.map((order) => {
      const orderObj = order.toObject();
      orderObj.items = orderObj.items.map((item) => ({
        ...item,
        productName:
          item.product && item.product.productName
            ? item.product.productName
            : "",
        product:
          item.product && item.product._id ? item.product._id : item.product,
      }));
      return orderObj;
    });
    res.json(ordersWithNames);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const isOwnerOrAdmin = (req, order) =>
  req.userData?.role === "admin" ||
  String(order.user?._id || order.user) === String(req.userData?.userId);

// Get a specific order by ID (its customer or an admin)
router.get("/:id", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: "Order not found" });
    }
    const order = await Order.findById(req.params.id)
      .populate("user", "-password")
      .populate("items.product");
    if (!order || !isOwnerOrAdmin(req, order)) {
      return res.status(404).json({ message: "Order not found" });
    }

    // Transform items to include productName
    const orderObj = order.toObject();
    orderObj.items = orderObj.items.map((item) => ({
      ...item,
      productName:
        item.product && item.product.productName
          ? item.product.productName
          : "",
      product:
        item.product && item.product._id ? item.product._id : item.product,
    }));

    res.json(orderObj);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update an order (admin). Cancelling or refunding returns any gift card money.
router.put("/:id", requireAdmin, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: "Order not found" });
    }
    const update = { ...(req.body || {}) };
    // Gift card and pricing fields only change through checkout and refunds.
    for (const field of ["giftCard", "amountDue", "total", "items", "user", "_id"]) delete update[field];
    update.updatedAt = new Date();
    const updatedOrder = await Order.findByIdAndUpdate(req.params.id, update, {
      new: true,
      runValidators: true,
    });
    if (!updatedOrder) return res.status(404).json({ message: "Order not found" });
    if (
      updatedOrder.giftCard?.amount > 0 &&
      (updatedOrder.status === "Cancelled" || updatedOrder.paymentStatus === "Refunded")
    ) {
      await giftCardLedger.refundOrder(updatedOrder._id);
    }
    res.json(updatedOrder);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Delete an order: an admin, or the customer while it's still pending.
router.delete("/:id", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: "Order not found" });
    }
    const order = await Order.findById(req.params.id);
    if (!order || !isOwnerOrAdmin(req, order)) {
      return res.status(404).json({ message: "Order not found" });
    }
    if (req.userData?.role !== "admin" && order.status !== "Pending") {
      return res
        .status(400)
        .json({ message: "This order is already being processed. Please contact us to cancel it." });
    }
    if (order.giftCard?.amount > 0) await giftCardLedger.refundOrder(order._id);
    await Order.deleteOne({ _id: order._id });
    res.json({ message: "Order deleted" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
