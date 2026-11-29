/**
 * Online order payments.
 *
 * The order is created (Not Paid) before the customer pays, with its own
 * invoice number. Only Payable's signed notification for that invoice marks it
 * Paid, so the order always holds exactly what was paid for.
 */
const mongoose = require("mongoose");
const Order = require("../models/Oder");
const Product = require("../models/Product");
const Cart = require("../models/Cart");
const User = require("../models/User");
const giftCardLedger = require("./giftCardLedger");
// Loaded on first use: the mailer needs SMTP settings that payment routes and tests may not have.
const mailer = () => require("../utils/mailer");

const INVOICE_PREFIX = "ORD-";
/** Unpaid online orders are cancelled (and gift cards refunded) after this. */
const UNPAID_TTL_MS = 2 * 60 * 60 * 1000;
const ADMIN_EMAIL = "canelaceylonbycinnamoninc@gmail.com";
const FALLBACK_EMAIL = "vimukthideshanpeiris@gmail.com";

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const httpError = (message, status = 400) => Object.assign(new Error(message), { status });

const invoiceIdFor = (orderId) => `${INVOICE_PREFIX}${orderId}`;
const isOrderInvoice = (invoiceId) => String(invoiceId || "").startsWith(INVOICE_PREFIX);

/** Items and total from the product catalogue; the browser only says what and how many. */
const priceItems = async (rawItems) => {
  let items = rawItems;
  if (typeof items === "string") items = JSON.parse(items);
  if (!Array.isArray(items) || !items.length) throw httpError("Your order has no items.");
  const productIds = items.map((it) => String(it.product || it.productId || ""));
  if (productIds.some((id) => !mongoose.isValidObjectId(id))) {
    throw httpError("An item in your order is invalid.");
  }
  const products = await Product.find({ _id: { $in: productIds } })
    .select("productName price")
    .lean();
  const productById = new Map(products.map((p) => [String(p._id), p]));
  const priced = items.map((it, i) => {
    const product = productById.get(productIds[i]);
    const quantity = Number(it.quantity);
    if (!product) throw httpError("A product in your order is no longer available.");
    if (!Number.isInteger(quantity) || quantity < 1) throw httpError("Invalid quantity.");
    return {
      product: product._id,
      productName: product.productName,
      quantity,
      price: Number(product.price),
    };
  });
  const total = round2(priced.reduce((sum, it) => sum + it.price * it.quantity, 0));
  return { items: priced, total };
};

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Emails the shop about a new (or newly paid) order. Never throws. */
const sendOrderEmail = async (order, user) => {
  const money = (n) => `LKR ${Number(n || 0).toFixed(2)}`;
  const rows = (order.items || [])
    .map(
      (item) => `
        <tr>
          <td style="padding: 8px; border: 1px solid #ddd;">${escapeHtml(item.productName || "Product")}</td>
          <td style="padding: 8px; border: 1px solid #ddd; text-align: center;">${item.quantity}</td>
          <td style="padding: 8px; border: 1px solid #ddd; text-align: right;">${money(item.price)}</td>
          <td style="padding: 8px; border: 1px solid #ddd; text-align: right;">${money(item.price * item.quantity)}</td>
        </tr>`,
    )
    .join("");
  const proof = order.proofImageUrl || order.proofPdfUrl;
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 700px; margin: 0 auto;">
      <h2 style="color: #8B4513; border-bottom: 3px solid #8B4513; padding-bottom: 10px;">New Order Notification</h2>
      <div style="background: #f9f9f9; padding: 15px; margin: 20px 0; border-radius: 5px;">
        <h3 style="color: #8B4513; margin-top: 0;">Order Details</h3>
        <p><strong>Order ID:</strong> ${order._id}</p>
        <p><strong>Customer:</strong> ${escapeHtml(user?.firstName)} ${escapeHtml(user?.lastName)}</p>
        <p><strong>Email:</strong> ${escapeHtml(user?.email)}</p>
        <p><strong>Phone:</strong> ${escapeHtml(user?.contactNo || "N/A")}</p>
        <p><strong>Payment Method:</strong> ${escapeHtml(String(order.paymentMethod || "").replace("_", " ").toUpperCase())}</p>
        <p><strong>Payment Status:</strong> <span style="color: ${order.paymentStatus === "Paid" ? "#28a745" : "#ffc107"}; font-weight: bold;">${escapeHtml(order.paymentStatus)}</span></p>
        ${order.paymentNote ? `<p><strong>Note:</strong> ${escapeHtml(order.paymentNote)}</p>` : ""}
        <p><strong>Order Date:</strong> ${new Date(order.createdAt || Date.now()).toLocaleString()}</p>
      </div>
      <div style="margin: 20px 0;">
        <h3 style="color: #8B4513;">Shipping Address</h3>
        <p style="padding: 10px; background: #f9f9f9; border-left: 4px solid #8B4513;">${escapeHtml(order.shippingAddress)}</p>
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
          <tbody>${rows}</tbody>
          <tfoot>
            <tr style="background: #f5f5f5; font-weight: bold;">
              <td colspan="3" style="padding: 10px; text-align: right; border: 1px solid #ddd;">Total:</td>
              <td style="padding: 10px; text-align: right; border: 1px solid #ddd; color: #8B4513;">${money(order.total)}</td>
            </tr>
            ${order.giftCard?.amount > 0 ? `<tr><td colspan="3" style="padding: 10px; text-align: right; border: 1px solid #ddd;">Gift card ${escapeHtml(order.giftCard.code)}:</td><td style="padding: 10px; text-align: right; border: 1px solid #ddd;">-${money(order.giftCard.amount)}</td></tr>` : ""}
          </tfoot>
        </table>
      </div>
      ${proof ? `<div style="margin: 20px 0;"><h3 style="color: #8B4513;">Payment Proof</h3><p><a href="${escapeHtml(proof)}" style="color: #8B4513;">View Payment Proof</a></p></div>` : ""}
      ${
        order.payableTransactionId
          ? `<div style="margin: 20px 0;"><h3 style="color: #8B4513;">Transaction Details</h3>
             <p><strong>Transaction ID:</strong> ${escapeHtml(order.payableTransactionId)}</p>
             ${order.payableOrderId ? `<p><strong>Payable order:</strong> ${escapeHtml(order.payableOrderId)}</p>` : ""}
             ${order.invoiceId ? `<p><strong>Invoice ID:</strong> ${escapeHtml(order.invoiceId)}</p>` : ""}</div>`
          : ""
      }
      <div style="margin-top: 30px; padding-top: 20px; border-top: 1px solid #ddd; color: #666; font-size: 12px;">
        <p>This is an automated notification from Canela Ceylon Online Store</p>
        <p>Please log in to the admin panel to process this order</p>
      </div>
    </div>`;
  const subject = `New Order Received - Order #${order._id}`;
  try {
    await mailer().sendMail({ from: process.env.SMTP_USER, to: ADMIN_EMAIL, subject, html });
  } catch (error) {
    console.error(`Order ${order._id}: notification email failed:`, error.message);
    try {
      await mailer().sendMail({ from: process.env.SMTP_USER, to: FALLBACK_EMAIL, subject, html });
    } catch (fallbackError) {
      console.error(`Order ${order._id}: fallback email failed:`, fallbackError.message);
    }
  }
};

/** Takes the ordered items out of stock and the customer's cart. Never throws. */
const applyStockAndCart = async (order) => {
  try {
    for (const item of order.items || []) {
      await Product.findByIdAndUpdate(item.product, { $inc: { quantity: -item.quantity } });
    }
    await Cart.updateOne(
      { userId: order.user },
      { $pull: { items: { productId: { $in: (order.items || []).map((i) => i.product) } } } },
    );
  } catch (error) {
    console.error(`Order ${order._id}: stock/cart update failed:`, error.message);
  }
};

/**
 * Creates an unpaid online order. A gift card is spent now (and given back if
 * the order is cancelled or expires) so the amount charged is final.
 */
const createUnpaidOnlineOrder = async ({ userId, rawItems, giftCardCode }) => {
  const user = await User.findById(userId).lean();
  if (!user || !user.address) throw httpError("Add a shipping address to your account first.");
  if (!user.email) throw httpError("Add an email address to your account first.");

  const { items, total } = await priceItems(rawItems);
  const _id = new mongoose.Types.ObjectId();
  const order = {
    _id,
    user: userId,
    items,
    total,
    shippingAddress: user.address,
    paymentMethod: "online",
    paymentStatus: "Not Paid",
    status: "Pending",
    invoiceId: invoiceIdFor(_id),
    amountDue: total,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  let giftCardApplied = 0;
  const code = String(giftCardCode || "").trim();
  if (code) {
    const { amount, card } = await giftCardLedger.redeem({ code, maxAmount: total, orderId: _id });
    giftCardApplied = amount;
    const { maskCode } = require("./giftCardService");
    order.giftCard = { cardId: card._id, code: maskCode(card.code), amount };
    order.amountDue = round2(total - amount);
  }
  if (!(order.amountDue > 0)) {
    if (giftCardApplied > 0) await giftCardLedger.refundOrder(_id);
    throw httpError("Your gift card covers the whole order. Place it with the gift card instead.");
  }

  try {
    return { order: await new Order(order).save(), user };
  } catch (error) {
    if (giftCardApplied > 0) await giftCardLedger.refundOrder(_id);
    throw error;
  }
};

/** Cancels an unpaid online order and returns its gift card money. True if it cancelled it. */
const cancelUnpaidOrder = async (orderId, reason) => {
  const cancelled = await Order.findOneAndUpdate(
    { _id: orderId, paymentMethod: "online", paymentStatus: "Not Paid", status: { $ne: "Cancelled" } },
    { $set: { status: "Cancelled", paymentNote: reason, updatedAt: new Date() } },
    { new: true },
  );
  if (!cancelled) return false;
  if (cancelled.giftCard?.amount > 0) await giftCardLedger.refundOrder(cancelled._id);
  return true;
};

/** Cancels unpaid online orders older than the payment window. */
const expireStaleUnpaidOrders = async (now = Date.now()) => {
  const stale = await Order.find({
    paymentMethod: "online",
    paymentStatus: "Not Paid",
    status: { $ne: "Cancelled" },
    createdAt: { $lt: new Date(now - UNPAID_TTL_MS) },
  })
    .select("_id")
    .lean();
  for (const { _id } of stale) {
    await cancelUnpaidOrder(_id, "Payment not completed in time; order cancelled automatically.");
  }
  return stale.length;
};

/**
 * Called only from Payable's signed notification. Marks the order with this
 * invoice Paid if the amount matches, then fulfils it once.
 */
const confirmOnlinePayment = async ({ invoiceId, amount, currency, transactionId, payableOrderId }) => {
  const order = await Order.findOne({ invoiceId, paymentMethod: "online" });
  if (!order) return { found: false };
  if (order.paymentStatus === "Paid") return { found: true, alreadyPaid: true, orderId: order._id };

  const notes = [];
  let paymentStatus = "Paid";
  const paid = round2(amount);
  if (String(currency || "LKR").toUpperCase() !== "LKR" || Math.abs(paid - round2(order.amountDue)) > 0.01) {
    paymentStatus = "Pending";
    notes.push(`Payable confirmed ${currency} ${paid} but ${order.amountDue} was due; check before shipping.`);
  }
  const wasCancelled = order.status === "Cancelled";
  if (wasCancelled) {
    notes.push("Payment arrived after the order was cancelled; it has been reopened.");
    if (order.giftCard?.amount > 0) {
      // Its gift card money was given back on cancellation.
      paymentStatus = "Pending";
      notes.push(`Collect the gift card part (${order.giftCard.amount}) again.`);
    }
  }

  const update = {
    paymentStatus,
    payableTransactionId: transactionId,
    payableOrderId,
    paymentConfirmedAt: new Date(),
    updatedAt: new Date(),
  };
  if (wasCancelled) update.status = "Pending";
  if (notes.length) update.paymentNote = notes.join(" ");

  // Conditional so two notifications can't both fulfil the order.
  const updated = await Order.findOneAndUpdate(
    { _id: order._id, paymentStatus: { $nin: ["Paid", "Pending"] } },
    { $set: update },
    { new: true },
  );
  if (!updated) return { found: true, alreadyPaid: true, orderId: order._id };

  await applyStockAndCart(updated);
  let user = null;
  try {
    user = await User.findById(updated.user).lean();
  } catch (error) {
    console.error(`Order ${updated._id}: customer lookup for email failed:`, error.message);
  }
  await sendOrderEmail(updated, user);
  return { found: true, confirmed: paymentStatus === "Paid", orderId: updated._id };
};

module.exports = {
  INVOICE_PREFIX,
  UNPAID_TTL_MS,
  invoiceIdFor,
  isOrderInvoice,
  priceItems,
  sendOrderEmail,
  applyStockAndCart,
  createUnpaidOnlineOrder,
  cancelUnpaidOrder,
  expireStaleUnpaidOrders,
  confirmOnlinePayment,
};
