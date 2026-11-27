const mongoose = require("mongoose");

/**
 * Company-wide costing settings: one document. Kept on the server so every
 * admin sees reports converted with the same exchange rates.
 */
const costingSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: "default", unique: true },
    baseCurrency: { type: String, default: "LKR", uppercase: true },
    // Value of 1 unit of each foreign currency in the base currency, e.g. { USD: 300 }.
    fxRates: { type: Map, of: Number, default: {} },
    updatedBy: String,
  },
  { timestamps: true },
);

module.exports = mongoose.model("CostingSettings", costingSettingsSchema);
