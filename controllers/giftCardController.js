const mongoose = require("mongoose");
const GiftCard = require("../models/GiftCard");
const GiftCardSkin = require("../models/GiftCardSkin");
const User = require("../models/User");
const giftCards = require("../services/giftCardService");
const ledger = require("../services/giftCardLedger");

const MAX_BULK = 500;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

const fail = (res, error, fallback) => {
  const status = error.status || (error.name === "ValidationError" ? 400 : 500);
  if (status >= 500) console.error(fallback, error);
  return res
    .status(status)
    .json({ message: error.status || status === 400 ? error.message : fallback });
};

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const skinDto = (skin) =>
  skin && {
    _id: skin._id,
    name: skin.name,
    hasImage: Boolean(skin.imageType),
    imageVersion: skin.imageVersion || 0,
    backgroundColor: skin.backgroundColor,
    textColor: skin.textColor,
    accentColor: skin.accentColor,
    overlay: skin.overlay,
    textAlign: skin.textAlign,
    active: skin.active,
    isDefault: skin.isDefault,
    customerSelectable: Boolean(skin.customerSelectable),
    builtIn: Boolean(skin.builtInKey),
    createdAt: skin.createdAt,
    updatedAt: skin.updatedAt,
  };

const cardDto = (card, skin) => ({
  _id: card._id,
  code: giftCards.formatCode(card.code),
  initialValue: card.initialValue,
  balance: card.balance,
  currency: card.currency,
  status: GiftCard.effectiveStatus(card),
  expiresAt: card.expiresAt,
  recipientName: card.recipientName,
  recipientEmail: card.recipientEmail,
  senderName: card.senderName,
  message: card.message,
  batchLabel: card.batchLabel,
  internalNote: card.internalNote,
  voidReason: card.voidReason,
  voidedAt: card.voidedAt,
  createdAt: card.createdAt,
  source: card.source || "admin",
  linkedToAccount: Boolean(card.recipientUserId),
  purchase: card.purchase?.invoiceId
    ? {
        method: card.purchase.method,
        amount: card.purchase.amount,
        proofUrl: card.purchase.proofUrl,
        paidAt: card.purchase.paidAt,
        invoiceId: card.purchase.invoiceId,
      }
    : undefined,
  skinId: card.skinId,
  skin: skinDto(skin),
});

/** Skins for a set of cards; cards without one get the default skin. */
const loadSkins = async (cards) => {
  const ids = [...new Set(cards.map((c) => c.skinId && String(c.skinId)).filter(Boolean))];
  const [skins, fallback] = await Promise.all([
    ids.length ? GiftCardSkin.find({ _id: { $in: ids } }).lean() : [],
    GiftCardSkin.findOne({ isDefault: true }).lean(),
  ]);
  const byId = new Map(skins.map((s) => [String(s._id), s]));
  return (card) => byId.get(String(card.skinId)) || fallback || null;
};

const optionalText = (value, max) => {
  if (value == null) return undefined;
  const text = String(value).trim();
  if (text.length > max) throw badRequest(`Text is limited to ${max} characters.`);
  return text || undefined;
};

const parseExpiry = (value) => {
  if (value == null || value === "") return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw badRequest("Invalid expiry date.");
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(value))) date.setUTCHours(23, 59, 59, 999);
  if (date < new Date()) throw badRequest("Expiry date must be in the future.");
  return date;
};

const parseSkin = async (skinId) => {
  if (skinId == null || skinId === "") return undefined;
  if (!mongoose.isValidObjectId(skinId)) throw badRequest("Invalid design.");
  const skin = await GiftCardSkin.findById(skinId).select("active").lean();
  if (!skin) throw badRequest("Design not found.");
  if (!skin.active) throw badRequest("That design is archived. Choose an active one.");
  return skinId;
};

/**
 * The account a card belongs to: whichever account had this email when the
 * card was issued. Later email changes don't move cards between accounts.
 */
const accountFor = async (email) => {
  if (!email) return undefined;
  const user = await User.findOne({
    email: new RegExp(`^${escapeRegex(email)}$`, "i"),
  })
    .select("_id")
    .lean();
  return user?._id;
};

const recipientFields = (body) => {
  const email = optionalText(body.recipientEmail, 120)?.toLowerCase();
  if (email && !EMAIL.test(email)) throw badRequest("Recipient email is not valid.");
  return {
    recipientName: optionalText(body.recipientName, 60),
    recipientEmail: email,
    senderName: optionalText(body.senderName, 60),
    message: optionalText(body.message, 160),
  };
};

// ---- Admin: cards ---------------------------------------------------------

exports.listCards = async (req, res) => {
  try {
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 100);
    const filter = {};
    const now = new Date();
    switch (req.query.status) {
      case "active":
        Object.assign(filter, {
          status: "active",
          $or: [{ expiresAt: null }, { expiresAt: { $gte: now } }],
        });
        break;
      case "expired":
        Object.assign(filter, { status: "active", expiresAt: { $lt: now } });
        break;
      case "redeemed":
      case "void":
      case "pending":
        filter.status = req.query.status;
        break;
      default:
        break;
    }
    const search = String(req.query.q || "").trim();
    if (search) {
      const pattern = new RegExp(escapeRegex(search), "i");
      const code = giftCards.normalizeCode(search);
      const searchOr = [
        { recipientName: pattern },
        { recipientEmail: pattern },
        { batchLabel: pattern },
        ...(code.length >= 4 ? [{ code: new RegExp(escapeRegex(code)) }] : []),
      ];
      if (filter.$or) {
        filter.$and = [{ $or: filter.$or }, { $or: searchOr }];
        delete filter.$or;
      } else {
        filter.$or = searchOr;
      }
    }

    const [cards, total] = await Promise.all([
      GiftCard.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      GiftCard.countDocuments(filter),
    ]);
    const skinFor = await loadSkins(cards);
    res.json({
      cards: cards.map((card) => cardDto(card, skinFor(card))),
      page,
      limit,
      total,
      pages: Math.max(Math.ceil(total / limit), 1),
    });
  } catch (error) {
    fail(res, error, "Unable to load gift cards.");
  }
};

/** Totals finance cares about: what's been issued and what is still owed. */
exports.getSummary = async (req, res) => {
  try {
    const now = new Date();
    const [rows] = await GiftCard.aggregate([
      {
        $facet: {
          outstanding: [
            {
              $match: {
                status: "active",
                $or: [{ expiresAt: null }, { expiresAt: { $gte: now } }],
              },
            },
            { $group: { _id: "$currency", balance: { $sum: "$balance" }, count: { $sum: 1 } } },
          ],
          issued: [
            { $match: { status: { $nin: ["void", "pending"] } } },
            { $group: { _id: "$currency", value: { $sum: "$initialValue" }, count: { $sum: 1 } } },
          ],
          awaitingPayment: [{ $match: { status: "pending" } }, { $count: "count" }],
          expiringSoon: [
            {
              $match: {
                status: "active",
                balance: { $gt: 0 },
                expiresAt: { $gte: now, $lte: new Date(now.getTime() + 30 * 864e5) },
              },
            },
            { $count: "count" },
          ],
        },
      },
    ]);
    res.json({
      outstanding: rows.outstanding.map((r) => ({ currency: r._id, balance: r.balance, count: r.count })),
      issued: rows.issued.map((r) => ({ currency: r._id, value: r.value, count: r.count })),
      expiringSoon: rows.expiringSoon[0]?.count || 0,
      awaitingPayment: rows.awaitingPayment[0]?.count || 0,
    });
  } catch (error) {
    fail(res, error, "Unable to load gift card totals.");
  }
};

exports.createCards = async (req, res) => {
  try {
    const body = req.body || {};
    const quantity = Number(body.quantity || 1);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_BULK) {
      throw badRequest(`Quantity must be a whole number from 1 to ${MAX_BULK}.`);
    }
    const value = Number(body.value);
    if (!(value >= 1) || value > 1_000_000) throw badRequest("Enter a card value from 1 to 1,000,000.");
    const currency = String(body.currency || "LKR").trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw badRequest("Invalid currency.");

    const recipient = recipientFields(body);
    if (quantity > 1 && (recipient.recipientEmail || recipient.recipientName)) {
      throw badRequest("Recipient details can only be set when issuing a single card.");
    }
    const shared = {
      initialValue: value,
      balance: value,
      currency,
      expiresAt: parseExpiry(body.expiresAt),
      skinId: await parseSkin(body.skinId),
      ...recipient,
      recipientUserId: await accountFor(recipient.recipientEmail),
      batchLabel: optionalText(body.batchLabel, 60),
      internalNote: optionalText(body.internalNote, 300),
      issuedBy: req.userData?.userId,
    };

    // Generate codes, re-rolling the (astronomically unlikely) collisions.
    const codes = new Set();
    for (let attempt = 0; codes.size < quantity && attempt < 5; attempt += 1) {
      const fresh = [];
      while (codes.size + fresh.length < quantity) {
        const code = giftCards.generateCode();
        if (!codes.has(code) && !fresh.includes(code)) fresh.push(code);
      }
      const taken = await GiftCard.find({ code: { $in: fresh } }).select("code").lean();
      const takenSet = new Set(taken.map((t) => t.code));
      fresh.filter((c) => !takenSet.has(c)).forEach((c) => codes.add(c));
    }
    if (codes.size < quantity) throw new Error("Could not generate unique codes.");

    const created = await GiftCard.insertMany([...codes].map((code) => ({ ...shared, code })));
    const skinFor = await loadSkins(created);
    res.status(201).json({
      cards: created.map((card) => cardDto(card.toObject(), skinFor(card))),
    });
  } catch (error) {
    fail(res, error, "Unable to generate gift cards.");
  }
};

/** Value and code are fixed once issued; personal details and design can change. */
exports.updateCard = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) throw badRequest("Invalid gift card id.");
    const card = await GiftCard.findById(req.params.id);
    if (!card) return res.status(404).json({ message: "Gift card not found." });
    if (card.status === "void") throw badRequest("A void card can't be edited.");

    const body = req.body || {};
    const update = recipientFields(body);
    for (const [key, value] of Object.entries(update)) {
      if (key in body) card[key] = value;
    }
    // Saving re-links the card to the account that owns this email now.
    if ("recipientEmail" in body) card.recipientUserId = await accountFor(card.recipientEmail);
    if ("expiresAt" in body) card.expiresAt = parseExpiry(body.expiresAt);
    if ("skinId" in body) card.skinId = await parseSkin(body.skinId);
    if ("internalNote" in body) card.internalNote = optionalText(body.internalNote, 300);
    await card.save();
    const skinFor = await loadSkins([card]);
    res.json(cardDto(card.toObject(), skinFor(card)));
  } catch (error) {
    fail(res, error, "Unable to update gift card.");
  }
};

exports.voidCard = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) throw badRequest("Invalid gift card id.");
    const reason = optionalText(req.body?.reason, 200);
    if (!reason) throw badRequest("Give a reason for voiding the card.");
    const card = await GiftCard.findOneAndUpdate(
      { _id: req.params.id, status: { $ne: "void" } },
      { $set: { status: "void", voidReason: reason, voidedAt: new Date() } },
      { new: true },
    ).lean();
    if (!card) return res.status(404).json({ message: "Gift card not found or already void." });
    const skinFor = await loadSkins([card]);
    res.json(cardDto(card, skinFor(card)));
  } catch (error) {
    fail(res, error, "Unable to void gift card.");
  }
};

// ---- Admin: skins ---------------------------------------------------------

const skinFields = (body) => {
  const fields = {};
  if ("name" in body) {
    fields.name = String(body.name || "").trim();
    if (!fields.name) throw badRequest("Give the design a name.");
  }
  for (const key of ["backgroundColor", "textColor", "accentColor"]) {
    if (key in body) {
      if (!/^#[0-9a-fA-F]{6}$/.test(String(body[key]))) throw badRequest(`${key} must be a colour like #AB8654.`);
      fields[key] = String(body[key]).toUpperCase();
    }
  }
  if ("overlay" in body) {
    if (!["none", "dark", "light"].includes(body.overlay)) throw badRequest("Invalid overlay.");
    fields.overlay = body.overlay;
  }
  if ("textAlign" in body) {
    if (!["left", "center"].includes(body.textAlign)) throw badRequest("Invalid text alignment.");
    fields.textAlign = body.textAlign;
  }
  // Multipart bodies send booleans as strings.
  if ("active" in body) fields.active = String(body.active) === "true";
  if ("isDefault" in body) fields.isDefault = String(body.isDefault) === "true";
  if ("customerSelectable" in body) {
    fields.customerSelectable = String(body.customerSelectable) === "true";
  }
  return fields;
};

const applyImage = (skin, file) => {
  if (!file) return;
  const type = giftCards.detectImageType(file.buffer);
  if (!type) throw badRequest("Upload a PNG, JPEG or WebP image.");
  skin.image = file.buffer;
  skin.imageType = type;
  skin.imageVersion = (skin.imageVersion || 0) + 1;
};

const makeOnlyDefault = async (skin) => {
  if (skin.isDefault) {
    await GiftCardSkin.updateMany({ _id: { $ne: skin._id } }, { $set: { isDefault: false } });
  }
};

exports.listSkins = async (req, res) => {
  try {
    const [skins, usage] = await Promise.all([
      GiftCardSkin.find().sort({ isDefault: -1, active: -1, updatedAt: -1 }).lean(),
      GiftCard.aggregate([{ $group: { _id: "$skinId", count: { $sum: 1 } } }]),
    ]);
    const used = new Map(usage.map((u) => [String(u._id), u.count]));
    res.json(skins.map((skin) => ({ ...skinDto(skin), cardCount: used.get(String(skin._id)) || 0 })));
  } catch (error) {
    fail(res, error, "Unable to load designs.");
  }
};

exports.createSkin = async (req, res) => {
  try {
    const fields = skinFields(req.body || {});
    if (!fields.name) throw badRequest("Give the design a name.");
    const skin = new GiftCardSkin({ ...fields, createdBy: req.userData?.userId });
    if ((await GiftCardSkin.countDocuments()) === 0) skin.isDefault = true;
    applyImage(skin, req.file);
    if (skin.isDefault) skin.active = true;
    await skin.save();
    await makeOnlyDefault(skin);
    res.status(201).json(skinDto(skin));
  } catch (error) {
    fail(res, error, "Unable to save design.");
  }
};

exports.updateSkin = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) throw badRequest("Invalid design id.");
    const skin = await GiftCardSkin.findById(req.params.id);
    if (!skin) return res.status(404).json({ message: "Design not found." });
    const fields = skinFields(req.body || {});
    if (skin.isDefault && fields.active === false) {
      throw badRequest("Choose another default design before archiving this one.");
    }
    if (skin.isDefault && fields.isDefault === false) {
      throw badRequest("Make another design the default instead; there must always be one.");
    }
    Object.assign(skin, fields);
    if (skin.isDefault) skin.active = true;
    applyImage(skin, req.file);
    await skin.save();
    await makeOnlyDefault(skin);
    res.json(skinDto(skin));
  } catch (error) {
    fail(res, error, "Unable to update design.");
  }
};

/** Deletes an unused design; one already on cards is archived so those cards keep their look. */
exports.deleteSkin = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) throw badRequest("Invalid design id.");
    const skin = await GiftCardSkin.findById(req.params.id).lean();
    if (!skin) return res.status(404).json({ message: "Design not found." });
    if (skin.isDefault) throw badRequest("Choose another default design before removing this one.");
    const inUse = await GiftCard.countDocuments({ skinId: skin._id });
    if (skin.builtInKey) {
      await GiftCardSkin.updateOne({ _id: skin._id }, { $set: { active: false } });
      return res.json({
        archived: true,
        message: "Built-in designs are archived rather than deleted. Restore it any time.",
      });
    }
    if (inUse) {
      await GiftCardSkin.updateOne({ _id: skin._id }, { $set: { active: false } });
      return res.json({
        archived: true,
        message: `Used by ${inUse} card(s), so it was archived instead of deleted. Those cards keep this design.`,
      });
    }
    await GiftCardSkin.deleteOne({ _id: skin._id });
    res.json({ deleted: true, message: "Design deleted." });
  } catch (error) {
    fail(res, error, "Unable to remove design.");
  }
};

// ---- Customers & public -----------------------------------------------------

/**
 * Cards linked to the signed-in account, plus cards they bought for others.
 * Matching is by account id, never by the (unverified, editable) email.
 */
exports.listMine = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    if (!mongoose.isValidObjectId(userId)) return res.json([]);
    const cards = await GiftCard.find({
      $or: [{ recipientUserId: userId }, { "purchase.userId": userId }],
      status: { $ne: "void" },
    })
      .sort({ createdAt: -1 })
      .lean();
    const skinFor = await loadSkins(cards);
    res.json(
      cards.map((card) => {
        const dto = cardDto(card, skinFor(card));
        dto.relation = String(card.recipientUserId) === String(userId) ? "received" : "bought";
        // Not usable until paid, so the code isn't shown yet.
        if (card.status === "pending") dto.code = giftCards.maskCode(card.code);
        delete dto.internalNote;
        delete dto.batchLabel;
        if (dto.purchase) delete dto.purchase.proofUrl;
        return dto;
      }),
    );
  } catch (error) {
    fail(res, error, "Unable to load your gift cards.");
  }
};

exports.checkBalance = async (req, res) => {
  try {
    const code = giftCards.normalizeCode(req.params.code);
    if (code.length !== giftCards.CODE_LENGTH) {
      return res.status(404).json({ message: "No gift card matches that code." });
    }
    const card = await GiftCard.findOne({ code }).lean();
    if (!card) return res.status(404).json({ message: "No gift card matches that code." });
    res.json({
      code: giftCards.maskCode(code),
      balance: card.status === "void" ? 0 : card.balance,
      initialValue: card.initialValue,
      currency: card.currency,
      status: GiftCard.effectiveStatus(card),
      expiresAt: card.expiresAt,
    });
  } catch (error) {
    fail(res, error, "Unable to check this gift card.");
  }
};

exports.getSkinImage = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).end();
    const skin = await GiftCardSkin.findById(req.params.id).select("+image imageType").lean();
    if (!skin?.image || !skin.imageType) return res.status(404).end();
    res.set({
      "Content-Type": skin.imageType,
      "Cache-Control": "public, max-age=604800, immutable",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "X-Content-Type-Options": "nosniff",
    });
    res.send(Buffer.from(skin.image.buffer || skin.image));
  } catch (error) {
    fail(res, error, "Unable to load design image.");
  }
};
