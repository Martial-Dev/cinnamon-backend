const express = require("express");
const checkAuth = require("../middleware/check-auth");
const requireAdmin = require("../middleware/require-admin");
const costingController = require("../controllers/costingController");

const router = express.Router();

// Cost and margin data is commercially sensitive: admin only.
router.use(checkAuth, requireAdmin);

router.get("/settings", costingController.getSettings);
router.put("/settings", costingController.updateSettings);
router.get("/sheets", costingController.getOverview);
router.get("/sheets/:productId/history", costingController.getHistory);
router.post("/sheets", costingController.createVersion);
router.delete("/sheets/:id", costingController.deleteVersion);
router.get("/material-prices", costingController.getMaterialPrices);
router.get("/profitability", costingController.getProfitability);
router.get("/sales-map", costingController.getSalesMap);

module.exports = router;
