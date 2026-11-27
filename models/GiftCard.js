const mongoose = require("mongoose");
const { Schema } = mongoose;

const giftCardSchema = new Schema(
  {
    // Stored without dashes, upper-case. Displayed as XXXX-XXXX-XXXX.
    code: { type: String, required: true, unique: true, index: true },
    initialValue: { type: Number, required: true, min: 1 },
    balance: { type: Number, required: true, min: 0 },
    currency: { type: String, default: "LKR", uppercase: true, trim: true },
    // pending: bought by a customer, waiting for payment to be confirmed.
    status: {
      type: String,
      enum: ["pending", "active", "redeemed", "void"],
      default: "active",
    },
    source: { type: String, enum: ["admin", "purchase"], default: "admin" },
    expiresAt: { type: Date },
    skinId: { type: Schema.Types.ObjectId, ref: "GiftCardSkin" },
    recipientName: { type: String, trim: true, maxlength: 60 },
    recipientEmail: { type: String, trim: true, lowercase: true, index: true },
    // The account the card belongs to. Set when it's issued to an email that
    // has an account; "My gift cards" only lists cards linked this way, so
    // changing your profile email can't reveal someone else's card.
    recipientUserId: { type: Schema.Types.ObjectId, ref: "User", index: true },
    senderName: { type: String, trim: true, maxlength: 60 },
    message: { type: String, trim: true, maxlength: 160 },
    // Groups cards generated together, e.g. a corporate order of 50.
    batchLabel: { type: String, trim: true, maxlength: 60, index: true },
    internalNote: { type: String, trim: true, maxlength: 300 },
    purchase: {
      userId: { type: Schema.Types.ObjectId, ref: "User", index: true },
      method: { type: String, enum: ["online", "bank_transfer"] },
      // Payable invoice number; unique so a payment can only activate one card.
      invoiceId: { type: String, index: { unique: true, sparse: true } },
      amount: Number,
      proofUrl: String,
      paidAt: Date,
      payableTransactionId: String,
      confirmedBy: String,
    },
    redemptions: {
      type: [
        new Schema(
          {
            orderId: { type: Schema.Types.ObjectId, ref: "Order" },
            amount: { type: Number, required: true },
            at: { type: Date, default: Date.now },
            refundedAt: Date,
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    voidedAt: Date,
    voidReason: { type: String, trim: true },
    issuedBy: String,
  },
  { timestamps: true },
);

/** Effective status: an active card past its expiry date counts as expired. */
giftCardSchema.statics.effectiveStatus = (card, now = new Date()) => {
  if (card.status !== "active") return card.status;
  if (card.expiresAt && new Date(card.expiresAt) < now) return "expired";
  return "active";
};

module.exports = mongoose.model("GiftCard", giftCardSchema);
