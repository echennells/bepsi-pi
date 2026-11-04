const { createResilientSocket } = require("../resilient-socket");
const { dispenseFromPayments, logPayment } = require("../machine");
const { notifyPaymentSuccess } = require("../payment-events");
const { ARKADE_WS_URL } = require("../env");

// Get human-readable name for a pin
const getPinName = (pinNo) => {
  return process.env[`PIN_${pinNo}_NAME`] || `pin ${pinNo}`;
};

const handleMessage = (data) => {
  const messageStr = data.toString("utf-8"); // Convert buffer to string
  console.log("[Arkade] Received message from BTCPay:", messageStr);

  // example: 518-5000.0
  const parts = messageStr.split("-");
  const pinNo = parts[0];
  const amount = parts[1] ? parseInt(parts[1]) : null;

  console.log("Parsed - Pin:", pinNo, "Amount:", amount);

  logPayment(pinNo, "sats", amount, "arkade");
  dispenseFromPayments(pinNo, "sats");

  // Notify frontend via SSE
  const drinkName = getPinName(pinNo);
  console.log("Notifying SSE - Pin:", pinNo, "Address: arkade, Drink:", drinkName);
  notifyPaymentSuccess(pinNo, "arkade", drinkName, "sats", amount);
};

// The shared heartbeat's 30 s pings also keep BTCPay from closing an idle socket at 60 s.
const connection = createResilientSocket({
  label: "Arkade",
  urls: [ARKADE_WS_URL],
  onMessage: (conn, data) => handleMessage(data),
});

const startArkadeListener = async () => {
  connection.start();
};

const getArkadeHealth = () => ({ ...connection.health });

module.exports = {
  startArkadeListener,
  getArkadeHealth,
};
