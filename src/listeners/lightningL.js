const { createResilientSocket } = require("../resilient-socket");
const { dispenseFromPayments, logPayment } = require("../machine");
const { notifyPaymentSuccess } = require("../payment-events");
const { LIGHTNING_LNBIT_URL } = require("../env");

let lastPaymentAt = null;
let lastPaymentPin = null;

const handleMessage = (data) => {
  const messageStr = data.toString("utf-8"); // Convert buffer to string
  console.log("Received message from LNbits server:", messageStr);
  // example: 0-1000 or 516-1000. The LNbits Bitcoin Switch sends "<pin>-<relay on-time in
  // ms>", not the price, so the price comes from LIGHTNING_PIN_<pin>_AMOUNT (sats), set to
  // match the switch's prices in LNbits. Unset means the sale is recorded without an amount.
  const pinNo = messageStr.split("-")[0];
  const price = parseInt(process.env[`LIGHTNING_PIN_${pinNo}_AMOUNT`], 10);
  const amount = Number.isNaN(price) ? null : price;
  lastPaymentAt = Date.now();
  lastPaymentPin = pinNo;

  logPayment(pinNo, "sats", amount, "lightning");
  dispenseFromPayments(pinNo, "sats");

  // Notify frontend via SSE
  console.log("[Lightning] Notifying SSE - payment received");
  notifyPaymentSuccess(pinNo, "lightning", null, "sats", amount);
};

// LNbits only talks on this socket when an invoice is paid (plus its 20 s pings), so the
// shared heartbeat is what notices a connection that died without a close.
const connection = createResilientSocket({
  label: "Lightning",
  urls: [LIGHTNING_LNBIT_URL],
  // Lightning is the main way people pay: retry at least once a minute.
  reconnectMaxMs: 60 * 1000,
  onMessage: (conn, data) => handleMessage(data),
});

const startLightningListener = async () => {
  connection.start();
};

const getLightningHealth = () => ({ ...connection.health, lastPaymentAt, lastPaymentPin });

module.exports = {
  startLightningListener,
  getLightningHealth,
};
