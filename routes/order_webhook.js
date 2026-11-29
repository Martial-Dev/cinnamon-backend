const express = require("express");
const router = express.Router();

/**
 * Old, unsigned Payable notification address. It can't prove a payment, so it
 * no longer changes orders: online orders are confirmed only by the signed
 * notification at /api/payments/webhook. Kept so Payable still gets a 200.
 */
router.post("/payment-notify", (req, res) => {
  const { payableTransactionId, statusMessage, invoiceNo } = req.body || {};
  console.log(
    `[Unsigned payment-notify ignored] invoice=${invoiceNo || "-"} tx=${payableTransactionId || "-"} status=${statusMessage || "-"}`,
  );
  return res.status(200).json({ success: true, processed: false });
});

module.exports = router;
