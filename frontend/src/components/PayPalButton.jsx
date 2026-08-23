import { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import axiosInstance from "../utils/axiosInstance";

const PAYPAL_CLIENT_ID = import.meta.env.VITE_PAYPAL_CLIENT_ID;

// Load the PayPal JS SDK once (script tag — avoids an extra npm dependency).
let sdkPromise = null;
function loadPayPalSdk() {
  if (window.paypal) return Promise.resolve(window.paypal);
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = `https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(PAYPAL_CLIENT_ID)}&currency=USD`;
    s.onload = () => resolve(window.paypal);
    s.onerror = () => reject(new Error("Failed to load PayPal SDK"));
    document.body.appendChild(s);
  });
  return sdkPromise;
}

// Renders PayPal Smart Buttons that create + capture an order on the backend.
// Only renders when VITE_PAYPAL_CLIENT_ID is configured (otherwise returns null).
export default function PayPalButton({ auctionId, onSuccess }) {
  const containerRef = useRef(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!PAYPAL_CLIENT_ID || !auctionId) return;
    let cancelled = false;
    let buttons;

    loadPayPalSdk()
      .then((paypal) => {
        if (cancelled || !containerRef.current) return;
        containerRef.current.innerHTML = "";
        buttons = paypal.Buttons({
          style: { layout: "vertical", color: "gold", shape: "pill", label: "paypal" },
          createOrder: async () => {
            const { data } = await axiosInstance.post("/api/v1/paypal/create-order", { auctionId });
            if (!data?.orderID) throw new Error(data?.message || "Could not start PayPal checkout");
            return data.orderID;
          },
          onApprove: async (data) => {
            try {
              const res = await axiosInstance.post("/api/v1/paypal/capture-order", {
                orderID: data.orderID,
                auctionId,
              });
              if (res.data?.success) {
                toast.success("Payment successful via PayPal!");
                onSuccess?.(res.data);
              } else {
                toast.error(res.data?.message || "Payment could not be completed");
              }
            } catch (e) {
              toast.error(e.response?.data?.message || "Payment failed. Please try again.");
            }
          },
          onError: (err) => {
            console.error("PayPal error:", err);
            setError("Something went wrong with PayPal. Please try again.");
          },
        });
        buttons.render(containerRef.current).catch(() => {});
      })
      .catch(() => setError("Could not load PayPal."));

    return () => {
      cancelled = true;
      try { buttons?.close?.(); } catch { /* ignore */ }
    };
  }, [auctionId]);

  if (!PAYPAL_CLIENT_ID) return null;

  return (
    <div>
      <div ref={containerRef} />
      {error && <p className="text-sm text-red-500 mt-2">{error}</p>}
    </div>
  );
}
