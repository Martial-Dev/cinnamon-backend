const GiftCard = require("../models/GiftCard");
const { normalizeCode, maskCode, CODE_LENGTH } = require("./giftCardService");

/**
 * Every change to a gift card's balance goes through here. Updates are single
 * conditional MongoDB operations, so two checkouts using the same card at the
 * same moment can never spend more than its balance.
 */

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

const usableFilter = (now = new Date()) => ({
  status: "active",
  balance: { $gt: 0 },
  $or: [{ expiresAt: null }, { expiresAt: { $gte: now } }],
});

const round2 = (n) => Math.round(n * 100) / 100;

/** Reads a card that can pay for something now, or explains why it can't. */
const findUsable = async (rawCode) => {
  const code = normalizeCode(rawCode);
  if (code.length !== CODE_LENGTH) throw fail("Enter the full 12-character gift card code.");
  const card = await GiftCard.findOne({ code }).lean();
  if (!card) throw fail("That gift card code wasn't found.", 404);
  const status = GiftCard.effectiveStatus(card);
  if (status === "pending") throw fail("This gift card is waiting for its payment to be confirmed.");
  if (status === "expired") throw fail("This gift card has expired.");
  if (status === "void") throw fail("This gift card is no longer valid.");
  if (status === "redeemed" || !(card.balance > 0)) throw fail("This gift card has no balance left.");
  return card;
};

const quote = async (rawCode) => {
  const card = await findUsable(rawCode);
  return {
    code: maskCode(card.code),
    balance: card.balance,
    currency: card.currency,
    expiresAt: card.expiresAt,
  };
};

/**
 * Spends up to `maxAmount` from the card for an order. Returns the amount
 * actually taken (the smaller of the balance and maxAmount).
 */
const redeem = async ({ code: rawCode, maxAmount, orderId, currency = "LKR" }) => {
  if (!(maxAmount > 0)) return { amount: 0, card: null };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const card = await findUsable(rawCode);
    if (card.currency !== currency) {
      throw fail(`This gift card is in ${card.currency} and can't pay for a ${currency} order.`);
    }
    const amount = round2(Math.min(card.balance, maxAmount));
    const updated = await GiftCard.findOneAndUpdate(
      { _id: card._id, ...usableFilter(), balance: { $gte: amount } },
      { $inc: { balance: -amount }, $push: { redemptions: { orderId, amount, at: new Date() } } },
      { new: true },
    ).lean();
    if (updated) {
      if (updated.balance <= 0.004) {
        await GiftCard.updateOne(
          { _id: updated._id, status: "active", balance: { $lte: 0.004 } },
          { $set: { status: "redeemed", balance: 0 } },
        );
      }
      return { amount, card: updated };
    }
    // Another checkout spent from the card between our read and write: retry.
  }
  throw fail("This gift card is being used elsewhere right now. Please try again.", 409);
};

/** Puts back everything an order took from gift cards. Safe to call twice. */
const refundOrder = async (orderId) => {
  const cards = await GiftCard.find({ "redemptions.orderId": orderId }).lean();
  let refunded = 0;
  for (const card of cards) {
    for (const entry of card.redemptions) {
      if (String(entry.orderId) !== String(orderId) || entry.refundedAt) continue;
      const result = await GiftCard.updateOne(
        {
          _id: card._id,
          redemptions: { $elemMatch: { orderId: entry.orderId, at: entry.at, refundedAt: null } },
        },
        {
          $inc: { balance: entry.amount },
          $set: { "redemptions.$.refundedAt": new Date() },
        },
      );
      if (result.modifiedCount) {
        refunded += entry.amount;
        await GiftCard.updateOne(
          { _id: card._id, status: "redeemed", balance: { $gt: 0 } },
          { $set: { status: "active" } },
        );
      }
    }
  }
  return refunded;
};

const addMonths = (date, months) => {
  const result = new Date(date);
  result.setMonth(result.getMonth() + months);
  return result;
};

/**
 * Activates a customer-bought card once its payment is confirmed. `amount`
 * and `currency` must match what the card costs, so a payment for a
 * different amount can't activate it. Idempotent.
 */
const activatePurchase = async ({ cardId, invoiceId, amount, currency, transactionId, confirmedBy }) => {
  const filter = cardId ? { _id: cardId } : { "purchase.invoiceId": invoiceId };
  const card = await GiftCard.findOne(filter).lean();
  if (!card || card.source !== "purchase") throw fail("Gift card purchase not found.", 404);
  if (card.status !== "pending") return { card, alreadyActive: card.status === "active" };
  if (amount != null && Number(amount).toFixed(2) !== Number(card.purchase.amount).toFixed(2)) {
    throw fail(`Paid amount ${amount} doesn't match the card price ${card.purchase.amount}.`, 409);
  }
  if (currency != null && String(currency).toUpperCase() !== card.currency) {
    throw fail(`Paid in ${currency}, but the card is priced in ${card.currency}.`, 409);
  }
  const paidAt = new Date();
  const updated = await GiftCard.findOneAndUpdate(
    { _id: card._id, status: "pending" },
    {
      $set: {
        status: "active",
        expiresAt: addMonths(paidAt, 12),
        "purchase.paidAt": paidAt,
        "purchase.payableTransactionId": transactionId,
        "purchase.confirmedBy": confirmedBy,
      },
    },
    { new: true },
  ).lean();
  return { card: updated || card, activated: Boolean(updated) };
};

module.exports = { quote, redeem, refundOrder, activatePurchase, findUsable };
