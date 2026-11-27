const crypto = require("crypto");
const mongoose = require("mongoose");
const GiftCard = require("../models/GiftCard");
const GiftCardSkin = require("../models/GiftCardSkin");
const User = require("../models/User");
const giftCards = require("../services/giftCardService");
const ledger = require("../services/giftCardLedger");

// Customer purchase limits (LKR).
const MIN_VALUE = 1000;
const MAX_VALUE = 100000;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const badRequest = (message, status = 400) => Object.assign(new Error(message), { status });

const fail = (res, error, fallback) => {
  const status = error.status || (error.name === "ValidationError" ? 400 : 500);
  if (status >= 500) console.error(fallback, error);
  return res.status(status).json({ message: status < 500 ? error.message : fallback });
};

const text = (value, max, label) => {
  const result = String(value ?? "").trim();
  if (result.length > max) throw badRequest(`${label} is limited to ${max} characters.`);
  return result || undefined;
};

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const purchaseDto = (card) => ({
  _id: card._id,
  status: GiftCard.effectiveStatus(card),
  // The code only becomes visible (and usable) once the card is paid for.
  code: card.status === "pending" ? giftCards.maskCode(card.code) : giftCards.formatCode(card.code),
  value: card.initialValue,
  currency: card.currency,
  method: card.purchase?.method,
  invoiceId: card.purchase?.invoiceId,
  proofUploaded: Boolean(card.purchase?.proofUrl),
  recipientName: card.recipientName,
  recipientEmail: card.recipientEmail,
  expiresAt: card.expiresAt,
  createdAt: card.createdAt,
});

/** A pending purchase owned by the signed-in customer. */
const ownPurchase = async (req) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw badRequest("Purchase not found.", 404);
  const card = await GiftCard.findOne({
    _id: req.params.id,
    source: "purchase",
    "purchase.userId": req.userData?.userId,
  });
  if (!card) throw badRequest("Purchase not found.", 404);
  return card;
};

/** Designs customers can choose from in the shop. Public. */
exports.listShopSkins = async (req, res) => {
  try {
    const skins = await GiftCardSkin.find({ active: true, customerSelectable: true })
      .sort({ isDefault: -1, createdAt: 1 })
      .lean();
    res.json(
      skins.map((skin) => ({
        _id: skin._id,
        name: skin.name,
        hasImage: Boolean(skin.imageType),
        imageVersion: skin.imageVersion || 0,
        backgroundColor: skin.backgroundColor,
        textColor: skin.textColor,
        accentColor: skin.accentColor,
        overlay: skin.overlay,
        textAlign: skin.textAlign,
        isDefault: skin.isDefault,
      })),
    );
  } catch (error) {
    fail(res, error, "Unable to load gift card designs.");
  }
};

/**
 * Creates the card as "pending". The price is the card's value, worked out
 * here; nothing the browser sends can change what it costs.
 */
exports.createPurchase = async (req, res) => {
  try {
    const body = req.body || {};
    const value = Number(body.value);
    if (!Number.isInteger(value) || value < MIN_VALUE || value > MAX_VALUE) {
      throw badRequest(`Choose an amount from LKR ${MIN_VALUE.toLocaleString()} to LKR ${MAX_VALUE.toLocaleString()}.`);
    }
    if (!mongoose.isValidObjectId(body.skinId)) throw badRequest("Choose a design.");
    const skin = await GiftCardSkin.findOne({
      _id: body.skinId,
      active: true,
      customerSelectable: true,
    })
      .select("_id")
      .lean();
    if (!skin) throw badRequest("That design isn't available. Please choose another.");

    const recipientName = text(body.recipientName, 60, "Recipient name");
    const recipientEmail = text(body.recipientEmail, 120, "Recipient email")?.toLowerCase();
    if (recipientEmail && !EMAIL.test(recipientEmail)) throw badRequest("The recipient's email looks wrong.");
    const senderName = text(body.senderName, 60, "Your name");
    const message = text(body.message, 160, "Message");

    // Don't let one account pile up unpaid cards.
    const userId = req.userData.userId;
    const openCount = await GiftCard.countDocuments({
      "purchase.userId": userId,
      status: "pending",
    });
    if (openCount >= 5) {
      throw badRequest("You have 5 gift cards waiting for payment. Finish or cancel one first.", 429);
    }

    let recipientUserId;
    if (recipientEmail) {
      const owner = await User.findOne({ email: new RegExp(`^${escapeRegex(recipientEmail)}$`, "i") })
        .select("_id")
        .lean();
      recipientUserId = owner?._id;
    }

    let card;
    for (let attempt = 0; attempt < 3 && !card; attempt += 1) {
      try {
        card = await GiftCard.create({
          code: giftCards.generateCode(),
          initialValue: value,
          balance: value,
          currency: "LKR",
          status: "pending",
          source: "purchase",
          skinId: skin._id,
          recipientName,
          recipientEmail,
          recipientUserId,
          senderName,
          message,
          issuedBy: userId,
          purchase: {
            userId,
            amount: value,
            invoiceId: `GC-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
          },
        });
      } catch (error) {
        if (error.code !== 11000) throw error; // duplicate code or invoice: retry
      }
    }
    if (!card) throw new Error("Could not create the gift card.");
    res.status(201).json(purchaseDto(card));
  } catch (error) {
    fail(res, error, "Unable to start the gift card purchase.");
  }
};

exports.getPurchase = async (req, res) => {
  try {
    res.json(purchaseDto(await ownPurchase(req)));
  } catch (error) {
    fail(res, error, "Unable to load this purchase.");
  }
};

/** Builds the Payable payment for the card on the server, with the server's price. */
exports.payOnline = async (req, res) => {
  try {
    const card = await ownPurchase(req);
    if (card.status !== "pending") throw badRequest("This gift card is already paid for.");

    const { getPayableConfig, getCheckValue, getSdkScriptUrl, sanitizeOrderDescription, isHttpsUrl } =
      require("../routes/payments").payable;
    const config = getPayableConfig(req.body?.testMode);
    if (!config.valid) throw badRequest("Online payment isn't configured. Please pay by bank transfer.", 503);

    // Must be the signed webhook (routes/payments.js /webhook): it's the only
    // notification that proves the amount paid.
    const notifyUrl =
      process.env.GIFT_CARD_NOTIFY_URL ||
      (process.env.PUBLIC_API_URL ? `${process.env.PUBLIC_API_URL.replace(/\/+$/, "")}/api/payments/webhook` : "");
    if (!isHttpsUrl(notifyUrl)) {
      throw badRequest(
        "Online gift card payments need GIFT_CARD_NOTIFY_URL (an https address for /api/payments/webhook). Please pay by bank transfer for now.",
        503,
      );
    }
    const returnUrl = isHttpsUrl(req.body?.returnUrl) ? req.body.returnUrl : process.env.PAYMENT_RETURN_URL || "";

    const user = await User.findById(req.userData.userId).lean();
    if (!user?.email) throw badRequest("Add an email address to your account first.");
    if (!user.address) throw badRequest("Add a billing address to your account first.");

    const amount = Number(card.purchase.amount).toFixed(2);
    card.purchase.method = "online";
    await card.save();

    res.json({
      sdkUrl: getSdkScriptUrl(config.testMode),
      testMode: config.testMode,
      payment: {
        notifyUrl,
        returnUrl,
        merchantKey: config.merchantKey,
        checkValue: getCheckValue({
          merchantKey: config.merchantKey,
          merchantToken: config.merchantToken,
          invoiceId: card.purchase.invoiceId,
          amount,
          currencyCode: card.currency,
        }),
        invoiceId: card.purchase.invoiceId,
        orderDescription: sanitizeOrderDescription(`Canela Ceylon gift card ${card.currency} ${card.initialValue}`),
        amount,
        currencyCode: card.currency,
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
  } catch (error) {
    fail(res, error, "Unable to start the online payment.");
  }
};

/** Bank transfer: stores the payment slip; an admin activates the card after checking it. */
exports.payByBankTransfer = async (req, res) => {
  try {
    const card = await ownPurchase(req);
    if (card.status !== "pending") throw badRequest("This gift card is already paid for.");
    const file = req.file;
    if (!file) throw badRequest("Attach a photo or PDF of your payment slip.");
    const isPdf = file.buffer.subarray(0, 4).toString("ascii") === "%PDF";
    if (!isPdf && !giftCards.detectImageType(file.buffer)) {
      throw badRequest("Upload the slip as a PNG, JPEG, WebP or PDF.");
    }
    // Loaded here so the rest of gift cards works without Firebase credentials.
    const uploadToStorage = require("../utils/firebase");
    const upload = typeof uploadToStorage === "function" ? uploadToStorage : uploadToStorage.default;
    card.purchase.proofUrl = await upload(
      file.buffer,
      isPdf ? "slip.pdf" : `slip.${giftCards.detectImageType(file.buffer).split("/")[1]}`,
      "gift-card-slips",
    );
    card.purchase.method = "bank_transfer";
    await card.save();
    res.json(purchaseDto(card));
  } catch (error) {
    fail(res, error, "Unable to upload the payment slip.");
  }
};

/** Cancels an unpaid purchase that has no slip uploaded. */
exports.cancelPurchase = async (req, res) => {
  try {
    const card = await ownPurchase(req);
    if (card.status !== "pending") throw badRequest("Paid gift cards can't be cancelled here.");
    if (card.purchase.proofUrl) {
      throw badRequest("A payment slip was uploaded for this card. Contact us to cancel it.");
    }
    await GiftCard.deleteOne({ _id: card._id, status: "pending" });
    res.json({ message: "Purchase cancelled." });
  } catch (error) {
    fail(res, error, "Unable to cancel the purchase.");
  }
};

/** Admin: activate after checking a bank transfer (or Payable's dashboard). */
exports.confirmPayment = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) throw badRequest("Invalid gift card id.");
    const result = await ledger.activatePurchase({
      cardId: req.params.id,
      confirmedBy: `admin:${req.userData?.userId}`,
    });
    res.json({ message: result.activated ? "Payment confirmed; the card is active." : "Already active." });
  } catch (error) {
    fail(res, error, "Unable to confirm the payment.");
  }
};

/** Checkout: what a code can pay. Signed-in customers only. */
exports.quote = async (req, res) => {
  try {
    res.json(await ledger.quote(req.body?.code));
  } catch (error) {
    fail(res, error, "Unable to check this gift card.");
  }
};

module.exports.LIMITS = { MIN_VALUE, MAX_VALUE };
