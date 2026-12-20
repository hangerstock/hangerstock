import Auction from "../models/auction.model.js";
import User from "../models/user.model.js";
import BidPayment from "../models/bidPayment.model.js";
import Commission from "../models/commission.model.js";
import {
  sendAuctionEndedSellerEmail,
  auctionWonAdminEmail,
  paymentCompletedEmail,
  sendShippingLabelToAdmin,
  sendShippingLabelToBuyer,
  sendShippingLabelToSeller,
} from "../utils/nodemailer.js";
import shippo from "../utils/shippo.js";
import { createPayPalOrder, capturePayPalOrder, getPayPalOrder } from "../utils/paypal.js";

const CLOSED = ["sold", "sold_buy_now", "ended", "reserve_not_met"];
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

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

// Same commission the Checkout page shows (auction.commissionAmount) for won
// auctions; current settings for buy-now (buyNow() stores it after payment).
async function commissionForPayable(auction, payable) {
  if (payable.context === "won" && auction.commissionAmount != null) {
    return auction.commissionAmount;
  }
  return commissionFor(payable.price);
}

// Shipping amount for the selected rate. Prefer the amount Shippo reports for
// the rate; fall back to the amount the client sent (same as the card flow).
async function resolveShipping(rateId, clientAmount) {
  if (!rateId) return 0;
  try {
    const rate = await shippo.rates.get(rateId);
    const amount = parseFloat(rate?.amount);
    if (Number.isFinite(amount)) return round2(amount);
  } catch (e) {
    console.error("PayPal: Shippo rate lookup failed, using client amount:", e.message);
  }
  const amount = parseFloat(clientAmount);
  return Number.isFinite(amount) && amount > 0 ? round2(amount) : 0;
}

async function expectedTotal(auction, payable, { rateId, shippingAmount }) {
  const commissionAmount = round2(await commissionForPayable(auction, payable));
  const shipping = payable.context === "won" ? await resolveShipping(rateId, shippingAmount) : 0;
  const total = round2(payable.price + commissionAmount + shipping);
  return { commissionAmount, shipping, total };
}

// Buy the selected Shippo label and email it (mirrors createCheckoutPayment).
async function purchaseLabel(auction, bidPayment, rateDetails) {
  const transaction = await shippo.transactions.create({
    rate: bidPayment.rateId,
    label_file_type: "PDF",
    async: false,
  });
  const estimatedDays = rateDetails?.estimatedDays || null;
  auction.shipping = {
    rate: {
      objectId: bidPayment.rateId,
      provider: rateDetails?.provider || "Unknown",
      serviceLevel: {
        name: rateDetails?.serviceLevel?.name || "Standard",
        token: rateDetails?.serviceLevel?.token || "",
        terms: "",
      },
      amount: bidPayment.shippingAmount || 0,
      currency: rateDetails?.currency || "USD",
      estimatedDays,
    },
    transaction: {
      objectId: transaction.objectId,
      status: "PURCHASED",
      labelUrl: transaction.labelUrl,
      trackingNumber: transaction.trackingNumber,
      trackingUrl: transaction.trackingUrlProvider,
      commercialInvoiceUrl: transaction.commercial_invoice_url || null,
      purchasedAt: new Date(),
      messages: transaction.messages || [],
    },
    tracking: {
      status: "PRE_TRANSIT",
      statusDetails: "Label purchased, awaiting carrier pickup",
      estimatedDelivery: estimatedDays
        ? new Date(Date.now() + estimatedDays * 24 * 60 * 60 * 1000)
        : null,
      actualDelivery: null,
      trackingHistory: [],
      lastUpdated: new Date(),
    },
  };
  await auction.save();

  const labelInfo = {
    labelUrl: transaction.labelUrl,
    trackingNumber: transaction.trackingNumber,
    trackingUrl: transaction.trackingUrlProvider,
    carrier: rateDetails?.provider,
    service: rateDetails?.serviceLevel?.name,
    estimatedDays,
    rateAmount: bidPayment.shippingAmount || 0,
    currency: rateDetails?.currency || "USD",
    purchasedAt: new Date(),
  };
  sendShippingLabelToSeller(auction.seller, auction, labelInfo).catch(console.error);
  sendShippingLabelToBuyer(auction.winner, auction, labelInfo).catch(console.error);
  const admins = await User.find({ userType: "admin" });
  admins.forEach((a) => sendShippingLabelToAdmin(a, auction, labelInfo).catch(console.error));

  return {
    trackingNumber: transaction.trackingNumber,
    trackingUrl: transaction.trackingUrlProvider,
    labelUrl: transaction.labelUrl,
  };
}

// POST /api/v1/paypal/create-order  { auctionId, shippingAmount?, rateId? }
export const createPaypalOrderCtrl = async (req, res) => {
  try {
    const { auctionId, shippingAmount, rateId } = req.body;
    const userId = req.user.id;

    const auction = await Auction.findById(auctionId).populate("seller", "_id");
    if (!auction) return res.status(404).json({ success: false, message: "Auction not found" });
    if (auction.seller._id.toString() === userId)
      return res.status(400).json({ success: false, message: "You cannot buy your own auction" });

    const payable = resolvePayable(auction, userId);
    if (!payable.ok) return res.status(400).json({ success: false, message: payable.message });

    const { total } = await expectedTotal(auction, payable, { rateId, shippingAmount });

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

// POST /api/v1/paypal/capture-order  { orderID, auctionId, shippingAmount?, rateId?, rateDetails? }
export const capturePaypalOrderCtrl = async (req, res) => {
  try {
    const { orderID, auctionId, shippingAmount, rateId, rateDetails } = req.body;
    const userId = req.user.id;
    if (!orderID) return res.status(400).json({ success: false, message: "Missing PayPal order ID" });

    const auction = await Auction.findById(auctionId).populate(
      "seller",
      "email username firstName lastName",
    );
    if (!auction) return res.status(404).json({ success: false, message: "Auction not found" });

    const payable = resolvePayable(auction, userId);
    if (!payable.ok) return res.status(400).json({ success: false, message: payable.message });

    const { commissionAmount, shipping, total } = await expectedTotal(auction, payable, {
      rateId,
      shippingAmount,
    });

    // Verify the order before capturing: it must be one we created for this
    // auction, in USD, for at least the amount owed. (Anyone with the public
    // client ID can create an order in the browser with any amount.)
    const order = await getPayPalOrder(orderID);
    const unit = order.purchase_units?.[0];
    const orderAmount = parseFloat(unit?.amount?.value || "0");
    if (
      unit?.custom_id !== `${auctionId}:${payable.context}` ||
      unit?.amount?.currency_code !== "USD" ||
      orderAmount + 0.005 < total
    ) {
      console.error("PayPal order mismatch:", { orderID, custom_id: unit?.custom_id, orderAmount, total });
      return res.status(400).json({
        success: false,
        message: "PayPal order does not match this checkout. Please try again.",
      });
    }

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

    // Payment record (mirrors the card checkout record)
    const bidPayment = await BidPayment.create({
      auction: auctionId,
      bidder: userId,
      bidAmount: payable.price,
      commissionAmount,
      shippingAmount: shipping,
      totalAmount: paidAmount || total,
      paymentIntentId: captureId,
      status: "succeeded",
      chargeAttempted: true,
      chargeSucceeded: true,
      type: payable.context === "won" ? "checkout_payment" : "final_commission",
      rateId: rateId || undefined,
      rateProvider: rateDetails?.provider,
      rateServiceLevel: rateDetails?.serviceLevel?.name,
      rateServiceToken: rateDetails?.serviceLevel?.token,
      rateAmount: rateId ? shipping : undefined,
      rateCurrency: rateDetails?.currency,
      rateEstimatedDays: rateDetails?.estimatedDays,
      metadata: { paypal: true, orderID, context: payable.context },
    });

    const populated = await Auction.findById(auctionId)
      .populate("seller", "username firstName lastName email")
      .populate("winner", "username firstName lastName email phone address");

    // Shipping label for won-auction checkout (best-effort, like the card flow)
    let shippingInfo = null;
    if (payable.context === "won" && rateId) {
      try {
        shippingInfo = await purchaseLabel(populated, bidPayment, rateDetails);
      } catch (shippingError) {
        console.error("PayPal: label purchase failed:", shippingError);
      }
    }

    // Emails (best-effort)
    paymentCompletedEmail(user, populated).catch(console.error);
    sendAuctionEndedSellerEmail(populated).catch(console.error);
    User.find({ userType: "admin" }).then((admins) =>
      admins.forEach((a) => auctionWonAdminEmail(a.email, populated, populated.winner).catch(console.error)),
    );

    return res.status(200).json({
      success: true,
      message: "Payment successful via PayPal.",
      data: {
        transactionId: captureId,
        auctionId: auction._id,
        paymentStatus: auction.paymentStatus,
        shipping: shippingInfo,
      },
    });
  } catch (error) {
    console.error("PayPal capture-order error:", error.response?.data || error.message);
    return res.status(500).json({ success: false, message: "Failed to capture PayPal payment" });
  }
};
