import axios from "axios";

// Live vs sandbox is controlled by PAYPAL_MODE ("live" | "sandbox", default sandbox)
export const paypalBase = () =>
  process.env.PAYPAL_MODE === "live"
    ? "https://api-m.paypal.com"
    : "https://api-m.sandbox.paypal.com";

export const isPayPalConfigured = () =>
  !!(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET);

// Get an OAuth2 access token from PayPal (client credentials)
export async function getPayPalAccessToken() {
  const { PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET } = process.env;
  if (!PAYPAL_CLIENT_ID || !PAYPAL_CLIENT_SECRET) {
    throw new Error("PayPal is not configured (missing PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET)");
  }
  const { data } = await axios.post(
    `${paypalBase()}/v1/oauth2/token`,
    "grant_type=client_credentials",
    {
      auth: { username: PAYPAL_CLIENT_ID, password: PAYPAL_CLIENT_SECRET },
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      timeout: 20000,
    },
  );
  return data.access_token;
}

// Create a PayPal order (CAPTURE intent). amount is a number (USD).
export async function createPayPalOrder({ amount, description, customId }) {
  const token = await getPayPalAccessToken();
  const { data } = await axios.post(
    `${paypalBase()}/v2/checkout/orders`,
    {
      intent: "CAPTURE",
      purchase_units: [
        {
          amount: { currency_code: "USD", value: Number(amount).toFixed(2) },
          description: (description || "HangerStock purchase").slice(0, 127),
          custom_id: customId,
        },
      ],
    },
    { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, timeout: 20000 },
  );
  return data; // { id, status, ... }
}

// Capture a previously-approved PayPal order
export async function capturePayPalOrder(orderId) {
  const token = await getPayPalAccessToken();
  const { data } = await axios.post(
    `${paypalBase()}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`,
    {},
    { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, timeout: 20000 },
  );
  return data; // { status: 'COMPLETED', purchase_units: [...] }
}

// Look up an order (used to verify amount/custom_id before capturing)
export async function getPayPalOrder(orderId) {
  const token = await getPayPalAccessToken();
  const { data } = await axios.get(
    `${paypalBase()}/v2/checkout/orders/${encodeURIComponent(orderId)}`,
    { headers: { Authorization: `Bearer ${token}` }, timeout: 20000 },
  );
  return data;
}
