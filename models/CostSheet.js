const mongoose = require("mongoose");
const { Schema } = mongoose;

const COST_CATEGORIES = [
  "raw_material",
  "packaging",
  "labour",
  "overhead",
  "logistics",
];

const costLineSchema = new Schema(
  {
    category: { type: String, enum: COST_CATEGORIES, required: true },
    name: { type: String, required: true, trim: true },
    // Amount used per sales unit, in `unit` (e.g. 0.1 kg of cinnamon, 1 pcs of bag).
    quantity: { type: Number, required: true, min: 0 },
    unit: { type: String, trim: true, default: "pcs" },
    // Cost of one `unit`, in the sheet's currency.
    unitCost: { type: Number, required: true, min: 0 },
    // Material lost in processing/wastage. 10 means you must buy 1 / 0.9 of `quantity`.
    lossPercent: { type: Number, min: 0, max: 95, default: 0 },
    // Where unitCost came from, so decision makers can tell real figures from estimates.
    source: {
      type: String,
      enum: ["manual", "purchase_order"],
      default: "manual",
    },
    sourceNote: { type: String, trim: true },
  },
  { _id: false },
);

/**
 * One version of a product's cost. Saving always creates a new version, so a
 * sale can be compared with the cost that applied on the day it was made.
 */
const costSheetSchema = new Schema(
  {
    productId: {
      type: Schema.Types.ObjectId,
      ref: "Product",
      required: true,
      index: true,
    },
    productName: { type: String, required: true, trim: true },
    version: { type: Number, required: true, min: 1 },
    effectiveFrom: { type: Date, required: true },
    currency: { type: String, default: "LKR", trim: true, uppercase: true },
    salesUnit: {
      label: { type: String, trim: true, default: "1 unit" },
      // Net product weight in one sales unit. Lets invoices billed in kg be
      // converted to sales units.
      netWeightGrams: { type: Number, min: 0 },
    },
    lines: { type: [costLineSchema], default: [] },
    // Selling costs charged as a percentage of the selling price.
    paymentFeePercent: { type: Number, min: 0, max: 50, default: 0 },
    otherSellingPercent: { type: Number, min: 0, max: 50, default: 0 },
    targetMarginPercent: { type: Number, min: 0, max: 90, default: 30 },
    // Denormalised from `lines` when saved, so reports needn't recompute it.
    unitCost: { type: Number, required: true, min: 0 },
    notes: { type: String, trim: true },
    createdBy: String,
  },
  { timestamps: true },
);

costSheetSchema.index({ productId: 1, version: 1 }, { unique: true });

module.exports = mongoose.model("CostSheet", costSheetSchema);
module.exports.COST_CATEGORIES = COST_CATEGORIES;
