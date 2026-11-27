const express = require("express");
const router = express.Router();
const Order = require("../models/Oder");
const Product = require("../models/Product");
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
const Cart = require("../models/Cart");
const transporter = require("../utils/mailer");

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

      // Parse items if sent as JSON string
      let items = req.body.items;
      if (typeof items === "string") {
        items = JSON.parse(items);
      }

      // Prices come from the product catalogue, not from the browser.
      if (!Array.isArray(items) || !items.length) {
        return res.status(400).json({ error: "Your order has no items." });
      }
      const productIds = items.map((it) => String(it.product || ""));
      if (productIds.some((id) => !mongoose.isValidObjectId(id))) {
        return res.status(400).json({ error: "An item in your order is invalid." });
      }
      const products = await Product.find({ _id: { $in: productIds } })
        .select("productName price")
        .lean();
      const productById = new Map(products.map((p) => [String(p._id), p]));
      try {
        items = items.map((it) => {
          const product = productById.get(String(it.product));
          const quantity = Number(it.quantity);
          if (!product) throw new Error("A product in your order is no longer available.");
          if (!Number.isInteger(quantity) || quantity < 1) throw new Error("Invalid quantity.");
          return {
            product: product._id,
            productName: product.productName,
            quantity,
            price: Number(product.price),
          };
        });
      } catch (itemError) {
        return res.status(400).json({ error: itemError.message });
      }
      const serverTotal =
        Math.round(items.reduce((sum, it) => sum + it.price * it.quantity, 0) * 100) / 100;
      const clientTotal = Number(req.body.total);
      const giftCardCode = String(req.body.giftCardCode || "").trim();

      // Extract payment-related fields
      const paymentMethod = req.body.paymentMethod || "bank_transfer";
      const transactionId = req.body.transactionId; // payableTransactionId
      const payableOrderId = req.body.payableOrderId;
      const invoiceId = req.body.invoiceId;
      const incomingPaymentStatus = req.body.paymentStatus; // e.g., Paid for online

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

      // For online payments, check idempotency if payment already confirmed
      if (paymentMethod === "online" && transactionId) {
        const confirmedPayment = await Order.findOne({
          payableTransactionId: transactionId,
          paymentStatus: "Paid",
        });
        if (confirmedPayment) {
          return res.status(200).json({
            message: "Order already created",
            orderId: confirmedPayment._id,
          });
        }
      }

      // Check duplicate invoiceId
      if (invoiceId) {
        const existingInvoice = await Order.findOne({ invoiceId });
        if (existingInvoice) {
          return res.status(200).json({
            message: "Order already exists",
            orderId: existingInvoice._id,
          });
        }
      }

      // Build order data
      const orderData = {
        _id: new mongoose.Types.ObjectId(),
        user: userId,
        items,
        total: serverTotal,
        shippingAddress: user.address,
        proofImageUrl,
        proofPdfUrl,
        paymentMethod,
        paymentStatus:
          incomingPaymentStatus ||
          (paymentMethod === "bank_transfer" ? "Pending" : "Paid"),
        // default status
        status: "Pending",
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      if (paymentMethod === "online") {
        orderData.payableTransactionId = transactionId || undefined;
        orderData.payableOrderId = payableOrderId || undefined;
        orderData.invoiceId = invoiceId || undefined;
        if (orderData.paymentStatus === "Paid") {
          orderData.paymentConfirmedAt = new Date();
        }
      }

      if (paymentMethod === "bank_transfer") {
        // Ensure bank transfers are pending until manual verification
        orderData.paymentStatus = "Pending";
      }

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
          // Online payments were charged before this request; never drop the
          // order. Keep it for an admin to settle instead.
          if (paymentMethod !== "online" || !transactionId) {
            return res.status(cardError.status || 400).json({ error: cardError.message });
          }
          orderData.paymentStatus = "Pending";
          notes.push(
            `Gift card couldn't be applied (${cardError.message}); collect ${Number(req.body.giftCardAmount) || 0} from the customer.`,
          );
        }
      }
      orderData.amountDue = Math.round((serverTotal - giftCardApplied) * 100) / 100;

      if (giftCardApplied > 0 && orderData.amountDue <= 0) {
        // Fully paid by gift card: no other payment involved.
        orderData.paymentMethod = "gift_card";
        orderData.paymentStatus = "Paid";
        orderData.paymentConfirmedAt = new Date();
        orderData.proofImageUrl = "";
        orderData.proofPdfUrl = "";
      } else if (giftCardApplied > 0 && paymentMethod === "online") {
        // The gateway charged the rest before this order existed; if the card
        // covered less than checkout expected, someone must collect the gap.
        const expected = Number(req.body.giftCardAmount);
        if (Number.isFinite(expected) && giftCardApplied + 0.01 < expected) {
          orderData.paymentStatus = "Pending";
          const gap = Math.round((expected - giftCardApplied) * 100) / 100;
          notes.push(
            `Gift card covered ${giftCardApplied} but checkout expected ${expected}; ${gap} still to collect.`,
          );
        }
      }
      if (paymentMethod === "gift_card" && orderData.amountDue > 0) {
        // Checkout expected the card to cover everything, but it didn't.
        orderData.paymentStatus = "Pending";
        orderData.paymentConfirmedAt = undefined;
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

      // Send order notification email
      try {
        const orderItemsHtml = items
          .map(
            (item) => `
            <tr>
              <td style="padding: 8px; border: 1px solid #ddd;">${
                item.productName || "Product"
              }</td>
              <td style="padding: 8px; border: 1px solid #ddd; text-align: center;">${
                item.quantity
              }</td>
              <td style="padding: 8px; border: 1px solid #ddd; text-align: right;">$${item.price.toFixed(
                2,
              )}</td>
              <td style="padding: 8px; border: 1px solid #ddd; text-align: right;">$${(
                item.price * item.quantity
              ).toFixed(2)}</td>
            </tr>
          `,
          )
          .join("");

        const mailOptions = {
          from: process.env.SMTP_USER,
          to: "canelaceylonbycinnamoninc@gmail.com",
          subject: `New Order Received - Order #${savedOrder._id}`,
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 700px; margin: 0 auto;">
              <h2 style="color: #8B4513; border-bottom: 3px solid #8B4513; padding-bottom: 10px;">New Order Notification</h2>
              
              <div style="background: #f9f9f9; padding: 15px; margin: 20px 0; border-radius: 5px;">
                <h3 style="color: #8B4513; margin-top: 0;">Order Details</h3>
                <p><strong>Order ID:</strong> ${savedOrder._id}</p>
                <p><strong>Customer:</strong> ${user.firstName} ${
            user.lastName
          }</p>
                <p><strong>Email:</strong> ${user.email}</p>
                <p><strong>Phone:</strong> ${user.contactNo || "N/A"}</p>
                <p><strong>Payment Method:</strong> ${paymentMethod
                  .replace("_", " ")
                  .toUpperCase()}</p>
                <p><strong>Payment Status:</strong> <span style="color: ${
                  orderData.paymentStatus === "Paid" ? "#28a745" : "#ffc107"
                }; font-weight: bold;">${orderData.paymentStatus}</span></p>
                <p><strong>Order Date:</strong> ${new Date(
                  savedOrder.createdAt,
                ).toLocaleString()}</p>
              </div>

              <div style="margin: 20px 0;">
                <h3 style="color: #8B4513;">Shipping Address</h3>
                <p style="padding: 10px; background: #f9f9f9; border-left: 4px solid #8B4513;">${
                  user.address
                }</p>
              </div>

              <div style="margin: 20px 0;">
                <h3 style="color: #8B4513;">Order Items</h3>
                <table style="width: 100%; border-collapse: collapse; margin-top: 10px;">
                  <thead>
                    <tr style="background: #8B4513; color: white;">
                      <th style="padding: 10px; text-align: left;">Product</th>
                      <th style="padding: 10px; text-align: center;">Quantity</th>
                      <th style="padding: 10px; text-align: right;">Price</th>
                      <th style="padding: 10px; text-align: right;">Subtotal</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${orderItemsHtml}
                  </tbody>
                  <tfoot>
                    <tr style="background: #f5f5f5; font-weight: bold;">
                      <td colspan="3" style="padding: 10px; text-align: right; border: 1px solid #ddd;">Total:</td>
                      <td style="padding: 10px; text-align: right; border: 1px solid #ddd; color: #8B4513;">$${
                        serverTotal
                      }</td>
                    </tr>
                  </tfoot>
                </table>
              </div>

              ${
                proofImageUrl || proofPdfUrl
                  ? `
              <div style="margin: 20px 0;">
                <h3 style="color: #8B4513;">Payment Proof</h3>
                <p><a href="${
                  proofImageUrl || proofPdfUrl
                }" style="color: #8B4513; text-decoration: underline;">View Payment Proof</a></p>
              </div>
              `
                  : ""
              }

              ${
                transactionId
                  ? `
              <div style="margin: 20px 0;">
                <h3 style="color: #8B4513;">Transaction Details</h3>
                <p><strong>Transaction ID:</strong> ${transactionId}</p>
                ${
                  payableOrderId
                    ? `<p><strong>Order ID:</strong> ${payableOrderId}</p>`
                    : ""
                }
                ${
                  invoiceId
                    ? `<p><strong>Invoice ID:</strong> ${invoiceId}</p>`
                    : ""
                }
              </div>
              `
                  : ""
              }

              <div style="margin-top: 30px; padding-top: 20px; border-top: 1px solid #ddd; color: #666; font-size: 12px;">
                <p>This is an automated notification from Canela Ceylon Online Store</p>
                <p>Please log in to the admin panel to process this order</p>
              </div>
            </div>
          `,
        };

        await transporter.sendMail(mailOptions);
        console.log(
          `Order notification email sent for order ${savedOrder._id}`,
        );
      } catch (emailError) {
        console.error("Failed to send order notification email:", emailError);
        // Try sending to fallback email
        try {
          const fallbackMailOptions = {
            from: process.env.SMTP_USER,
            to: "vimukthideshanpeiris@gmail.com",
            subject: `New Order Received - Order #${savedOrder._id}`,
            html: `
              <div style="font-family: Arial, sans-serif;">
                <h2 style="color: #8B4513;">New Order Notification</h2>
                <p><strong>Order ID:</strong> ${savedOrder._id}</p>
                <p><strong>Customer:</strong> ${user.firstName} ${user.lastName}</p>
                <p><strong>Total:</strong> $${req.body.total}</p>
                <p><strong>Payment Method:</strong> ${paymentMethod}</p>
                <p><strong>Payment Status:</strong> ${orderData.paymentStatus}</p>
                <p>Please check the admin panel for full order details.</p>
                <p style="color: red; font-size: 12px;">Note: This was sent to fallback email as primary email failed.</p>
              </div>
            `,
          };
          await transporter.sendMail(fallbackMailOptions);
          console.log(
            `Order notification sent to fallback email for order ${savedOrder._id}`,
          );
        } catch (fallbackError) {
          console.error("Failed to send to fallback email:", fallbackError);
        }
      }

      // The order (and any gift card payment) is saved. Housekeeping below must
      // not turn that into an error, or the customer may retry and pay twice.
      try {
        for (const item of items) {
          await Product.findByIdAndUpdate(
            item.product,
            { $inc: { quantity: -item.quantity } },
            { new: true },
          );
        }
        const productIdsOrdered = items.map((item) => item.product);
        await Cart.updateOne(
          { userId: userId },
          { $pull: { items: { productId: { $in: productIdsOrdered } } } },
        );
      } catch (housekeepingError) {
        console.error(`Order ${savedOrder._id}: stock/cart update failed:`, housekeepingError.message);
      }

      res.status(201).json(savedOrder);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  },
);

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
