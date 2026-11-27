const express = require("express");
const multer = require("multer");
const { rateLimit } = require("express-rate-limit");
const checkAuth = require("../middleware/check-auth");
const requireAdmin = require("../middleware/require-admin");
const controller = require("../controllers/giftCardController");
const purchases = require("../controllers/giftCardPurchaseController");

const router = express.Router();

const uploadDesign = (req, res, next) =>
  multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 4 * 1024 * 1024, files: 1 },
  }).single("image")(req, res, (error) => {
    if (error) {
      const message =
        error.code === "LIMIT_FILE_SIZE"
          ? "The design image must be 4 MB or smaller."
          : "Could not read the uploaded image.";
      return res.status(400).json({ message });
    }
    return next();
  });

const uploadSlip = (req, res, next) =>
  multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  }).single("slip")(req, res, (error) => {
    if (error) {
      const message =
        error.code === "LIMIT_FILE_SIZE"
          ? "The payment slip must be 8 MB or smaller."
          : "Could not read the uploaded slip.";
      return res.status(400).json({ message });
    }
    return next();
  });

const balanceLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { message: "Too many balance checks. Please wait a minute and try again." },
});

// Public
router.get("/check/:code", balanceLimiter, controller.checkBalance);
router.get("/skins", purchases.listShopSkins);
router.get("/skins/:id/image", controller.getSkinImage);

// Signed-in customers
router.get("/mine", checkAuth, controller.listMine);
router.post("/redeem/quote", checkAuth, balanceLimiter, purchases.quote);
router.post("/purchases", checkAuth, purchases.createPurchase);
router.get("/purchases/:id", checkAuth, purchases.getPurchase);
router.post("/purchases/:id/pay-online", checkAuth, purchases.payOnline);
router.post("/purchases/:id/bank-transfer", checkAuth, uploadSlip, purchases.payByBankTransfer);
router.delete("/purchases/:id", checkAuth, purchases.cancelPurchase);

// Admin
const admin = [checkAuth, requireAdmin];
router.get("/admin/summary", admin, controller.getSummary);
router.get("/admin/cards", admin, controller.listCards);
router.post("/admin/cards", admin, controller.createCards);
router.patch("/admin/cards/:id", admin, controller.updateCard);
router.post("/admin/cards/:id/void", admin, controller.voidCard);
router.post("/admin/cards/:id/confirm-payment", admin, purchases.confirmPayment);
router.get("/admin/skins", admin, controller.listSkins);
router.post("/admin/skins", admin, uploadDesign, controller.createSkin);
router.put("/admin/skins/:id", admin, uploadDesign, controller.updateSkin);
router.delete("/admin/skins/:id", admin, controller.deleteSkin);

module.exports = router;
