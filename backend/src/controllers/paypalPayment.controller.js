import Auction from "../models/auction.model.js";
import User from "../models/user.model.js";
import BidPayment from "../models/bidPayment.model.js";
import Commission from "../models/commission.model.js";
import {
  sendAuctionEndedSellerEmail,
  auctionWonAdminEmail,
  paymentCompletedEmail,
} from "../utils/nodemailer.js";
import { createPayPalOrder, capturePayPalOrder } from "../utils/paypal.js";

const CLOSED = ["sold", "sold_buy_now", "ended", "reserve_not_met"];

// Work out what this user owes for an auction, and which flow it is.
// Returns { ok, price, context } or { ok:false, message }.
function resolvePayable(auction, userId) {
  if (auction.paymentStatus === "completed") {
    return { ok: false, message: "This auction is already paid." };
  }
  const isWinner = auction.winner && auction.winner.toString() === userId;
  // Won-auction checkout: user won via bidding/offer, needs to pay finalPrice
  if (isWinner && CLOSED.includes(auction.status)) {
    return { ok: true, price: auction.finalPrice || auction.currentPrice, context: "won" };
  }
  // Buy-Now checkout: still active, has a buy-now price, no winner yet
  if (auction.status === "active" && auction.buyNowPrice && !auction.winner) {
    return { ok: true, price: auction.buyNowPrice, context: "buy_now" };
  }
  return { ok: false, message: "This auction is not available for payment." };
}

async function commissionFor(price) {
  const commission = await Commission.findOne();
  if (!commission) return 0;
  return commission.commissionType === "fixed"
    ? commission.commissionValue
    : (price * commission.commissionValue) / 100;
}

// POST /api/v1/paypal/create-order  { auctionId }
export const createPaypalOrderCtrl = async (req, res) => {
  try {
    const { auctionId } = req.body;
    const userId = req.user.id;

    const auction = await Auction.findById(auctionId).populate("seller", "_id");
    if (!auction) return res.status(404).json({ success: false, message: "Auction not found" });
    if (auction.seller._id.toString() === userId)
      return res.status(400).json({ success: false, message: "You cannot buy your own auction" });

    const payable = resolvePayable(auction, userId);
    if (!payable.ok) return res.status(400).json({ success: false, message: payable.message });

    const commissionAmount = await commissionFor(payable.price);
    const total = Math.round((payable.price + commissionAmount) * 100) / 100;

    const order = await createPayPalOrder({
      amount: total,
      description: auction.title,
      customId: `${auctionId}:${payable.context}`,
    });

    return res.status(200).json({ success: true, orderID: order.id, amount: total });
  } catch (error) {
    console.error("PayPal create-order error:", error.response?.data || error.message);
    return res.status(500).json({ success: false, message: "Failed to create PayPal order" });
  }
};

// POST /api/v1/paypal/capture-order  { orderID, auctionId }
export const capturePaypalOrderCtrl = async (req, res) => {
  try {
    const { orderID, auctionId } = req.body;
    const userId = req.user.id;

    const auction = await Auction.findById(auctionId).populate(
      "seller",
      "email username firstName lastName",
    );
    if (!auction) return res.status(404).json({ success: false, message: "Auction not found" });

    const payable = resolvePayable(auction, userId);
    if (!payable.ok) return res.status(400).json({ success: false, message: payable.message });

    // Capture the approved order
    const capture = await capturePayPalOrder(orderID);
    if (capture.status !== "COMPLETED") {
      return res.status(402).json({ success: false, message: "PayPal payment was not completed" });
    }
    const captureNode = capture.purchase_units?.[0]?.payments?.captures?.[0];
    const captureId = captureNode?.id || orderID;
    const paidAmount = parseFloat(captureNode?.amount?.value || "0");

    const user = await User.findById(userId);

    // Buy-Now: finalize the sale (sets winner, status, finalPrice, commission, cancels jobs)
    if (payable.context === "buy_now") {
      await auction.buyNow(userId, user.username);
    }

    // Mark payment complete
    auction.paymentStatus = "completed";
    auction.paymentMethod = "paypal";
    auction.paymentDate = new Date();
    auction.transactionId = captureId;
    await auction.save();

    // Payment record (mirrors the Stripe buy-now record)
    const commissionAmount = await commissionFor(payable.price);
    await BidPayment.create({
      auction: auctionId,
      bidder: userId,
      bidAmount: payable.price,
      commissionAmount,
      totalAmount: paidAmount || payable.price + commissionAmount,
      paymentIntentId: captureId,
      status: "succeeded",
      chargeAttempted: true,
      chargeSucceeded: true,
      type: "final_commission",
      metadata: { paypal: true, orderID, context: payable.context },
    });

    // Emails (best-effort)
    const populated = await Auction.findById(auctionId)
      .populate("seller", "username firstName lastName email")
      .populate("winner", "username firstName lastName email phone address");
    paymentCompletedEmail(user, populated).catch(console.error);
    sendAuctionEndedSellerEmail(populated).catch(console.error);
    User.find({ userType: "admin" }).then((admins) =>
      admins.forEach((a) => auctionWonAdminEmail(a.email, populated, populated.winner).catch(console.error)),
    );

    return res.status(200).json({
      success: true,
      message: "Payment successful via PayPal.",
      data: { transactionId: captureId, auctionId: auction._id, paymentStatus: auction.paymentStatus },
    });
  } catch (error) {
    console.error("PayPal capture-order error:", error.response?.data || error.message);
    return res.status(500).json({ success: false, message: "Failed to capture PayPal payment" });
  }
};
