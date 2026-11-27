const fs = require("fs");
const path = require("path");
const GiftCardSkin = require("../models/GiftCardSkin");

/** Designs that ship with the site. Artwork lives in assets/gift-card-skins. */
const BUILT_IN_SKINS = [
  {
    builtInKey: "classic-cinnamon",
    file: "classic.jpg",
    name: "Classic Cinnamon",
    backgroundColor: "#7A5230",
    textColor: "#FFFFFF",
    accentColor: "#F5E6C8",
    overlay: "dark",
    textAlign: "left",
    isDefault: true,
  },
  {
    builtInKey: "festive-spice",
    file: "festive.jpg",
    name: "Festive Spice",
    backgroundColor: "#5E1222",
    textColor: "#FFFFFF",
    accentColor: "#F3D58A",
    overlay: "dark",
    textAlign: "left",
  },
  {
    builtInKey: "ceylon-botanical",
    file: "botanical.jpg",
    name: "Ceylon Botanical",
    backgroundColor: "#F6EFE2",
    textColor: "#3B2414",
    accentColor: "#7A5A2E",
    overlay: "light",
    textAlign: "left",
  },
];

/**
 * Creates any built-in design that has never existed. Archived ones stay
 * archived; built-in designs are never hard-deleted (see deleteSkin).
 */
const seedBuiltInSkins = async ({ assetDir = path.join(__dirname, "../assets/gift-card-skins") } = {}) => {
  const existing = await GiftCardSkin.find({ builtInKey: { $exists: true } })
    .select("builtInKey")
    .lean();
  const have = new Set(existing.map((s) => s.builtInKey));
  const hasDefault = Boolean(await GiftCardSkin.exists({ isDefault: true }));
  const created = [];

  for (const spec of BUILT_IN_SKINS) {
    if (have.has(spec.builtInKey)) continue;
    const { file, isDefault, ...fields } = spec;
    const image = fs.readFileSync(path.join(assetDir, file));
    await GiftCardSkin.create({
      ...fields,
      image,
      imageType: "image/jpeg",
      imageVersion: 1,
      active: true,
      customerSelectable: true,
      // Never take the default away from a design an admin already chose.
      isDefault: Boolean(isDefault) && !hasDefault,
      createdBy: "system",
    });
    created.push(spec.name);
  }
  return created;
};

module.exports = { BUILT_IN_SKINS, seedBuiltInSkins };
