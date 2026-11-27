const mongoose = require("mongoose");

/**
 * A design ("skin") printed behind gift-card text. The artwork is stored in
 * MongoDB and served by the API, so browsers can draw it into a canvas for
 * download without cross-origin restrictions.
 */
const giftCardSkinSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    image: { type: Buffer, select: false },
    imageType: {
      type: String,
      enum: ["image/png", "image/jpeg", "image/webp"],
    },
    imageVersion: { type: Number, default: 0 },
    // Shown when no artwork has been uploaded, and behind transparent artwork.
    backgroundColor: { type: String, default: "#AB8654", match: /^#[0-9a-fA-F]{6}$/ },
    textColor: { type: String, default: "#FFFFFF", match: /^#[0-9a-fA-F]{6}$/ },
    accentColor: { type: String, default: "#F5E6C8", match: /^#[0-9a-fA-F]{6}$/ },
    // Shade over the artwork so text stays readable on busy designs.
    overlay: { type: String, enum: ["none", "dark", "light"], default: "dark" },
    textAlign: { type: String, enum: ["left", "center"], default: "left" },
    active: { type: Boolean, default: true },
    // Offered to customers buying a card in the shop.
    customerSelectable: { type: Boolean, default: false },
    // Set on the designs that ship with the site, so they're only seeded once.
    builtInKey: { type: String, index: { unique: true, sparse: true } },
    isDefault: { type: Boolean, default: false },
    createdBy: String,
  },
  { timestamps: true },
);

giftCardSkinSchema.virtual("hasImage").get(function hasImage() {
  return Boolean(this.imageType);
});

module.exports = mongoose.model("GiftCardSkin", giftCardSkinSchema);
