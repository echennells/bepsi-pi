// node --test test/  — the Spark listener against a fake SDK; no network, GPIO or ledger.
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { EventEmitter } = require("node:events");

// Stand-ins for the GPIO/ledger and SSE modules, installed before the listener loads them.
const calls = { dispensed: [], logged: [] };
const stub = (file, exports) => {
  const p = path.join(__dirname, "..", "src", file);
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
};
stub("machine.js", {
  dispenseFromPayments: async (pin, currency) => calls.dispensed.push({ pin, currency }),
  logPayment: (pin, currency, amount, method) => calls.logged.push({ pin, currency, amount, method }),
});
stub("payment-events.js", { notifyPaymentSuccess: () => {} });

const PIN = 516;
const TOKEN = "btkn1testtoken";
process.env.SPARK_VENDING_PINS = String(PIN);
process.env[`SPARK_PIN_${PIN}_ADDRESS`] = "sp1testaddress";
process.env[`SPARK_PIN_${PIN}_MNEMONIC`] = "test mnemonic";
process.env[`SPARK_PIN_${PIN}_AMOUNT`] = "2000";
process.env.SPARK_BEPSITOKEN_IDENTIFIER = TOKEN;
process.env[`SPARK_BEPSITOKEN_PIN_${PIN}_AMOUNT`] = "1";
process.env.SPARK_WALLET_REBUILD_BASE_MS = "50";
process.env.SPARK_WALLET_REBUILD_AFTER_FAILURES = "3";

const { getSparkHealth, _test } = require("../src/listeners/sparkL");

// Fake SparkWallet: each initialize() makes a new wallet that reads the shared `chain` state.
const chain = { tokens: 0, incoming: 0, error: null, initError: null, ln: new Map(), lnCount: 0 };
const wallets = [];
class FakeWallet extends EventEmitter {
  constructor() {
    super();
    this.sparkAddress = "sp1testaddress";
    this.dead = false;
    this.cleanedUp = false;
  }
  async getBalance() {
    if (this.dead) throw new Error("Channel has been shut down [traceId: x]");
    if (chain.error) throw new Error(chain.error);
    // SDK 0.15 shape: `balance` is the deprecated alias of satsBalance.available.
    return {
      balance: 0n,
      satsBalance: { available: 0n, owned: 0n, incoming: BigInt(chain.incoming) },
      tokenBalances: new Map([[TOKEN, { ownedBalance: BigInt(chain.tokens * 1e6), tokenMetadata: { decimals: 6 } }]]),
    };
  }
  async getSparkAddress() {
    return this.sparkAddress;
  }
  async cleanup() {
    this.cleanedUp = true;
  }
  async createLightningInvoice({ amountSats, expirySeconds }) {
    const id = `req-${++chain.lnCount}`;
    chain.ln.set(id, "INVOICE_CREATED");
    return { id, invoice: { encodedInvoice: `lnbc${amountSats}n1test${id}` }, expirySeconds };
  }
  async getLightningReceiveRequest(id) {
    return { id, status: chain.ln.get(id) };
  }
  static async initialize() {
    if (chain.initError) throw new Error(chain.initError);
    const wallet = new FakeWallet();
    wallets.push(wallet);
    return { wallet };
  }
}
_test.setSparkWallet(FakeWallet);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a wallet whose connection the SDK shut down is replaced, and a payment made meanwhile dispenses", async () => {
  await _test.loadPin(PIN);
  await _test.checkForTokenPayments(); // baseline
  assert.strictEqual(wallets.length, 1);

  // Outage: the SDK closes the wallet's channel for good; a token payment lands meanwhile.
  wallets[0].dead = true;
  chain.tokens = 1;
  await _test.checkForTokenPayments();
  assert.strictEqual(wallets[0].cleanedUp, true, "old wallet's connections closed");
  assert.strictEqual(_test.pinWallets.has(PIN), false, "dead wallet dropped");
  assert.strictEqual(getSparkHealth().walletRebuilds, 1);
  assert.deepStrictEqual(calls.dispensed, []);

  // Next poll builds a fresh wallet, sees the payment and dispenses it.
  await _test.checkForTokenPayments();
  assert.strictEqual(wallets.length, 2);
  assert.deepStrictEqual(calls.dispensed, [{ pin: PIN, currency: "tokens" }]);
  assert.deepStrictEqual(getSparkHealth().walletRebuildsPending, {});
  assert.ok(getSparkHealth().lastPollCompletedAt, "poll round completes again");
});

test("while a new wallet can't be built, rebuilds back off instead of retrying every poll", async () => {
  wallets.at(-1).dead = true;
  chain.initError = "connect EHOSTUNREACH";
  await _test.checkForTokenPayments(); // drops the dead wallet (attempt 1, immediate)
  await _test.checkForTokenPayments(); // init fails → attempt 2, wait 50 ms
  const pending = getSparkHealth().walletRebuildsPending[PIN];
  assert.strictEqual(pending.attempts, 2);
  const builtBefore = wallets.length;
  await _test.checkForTokenPayments(); // inside the backoff: no new initialize
  assert.strictEqual(wallets.length, builtBefore);

  chain.initError = null;
  await sleep(60);
  await _test.checkForTokenPayments();
  assert.strictEqual(wallets.length, builtBefore + 1, "rebuilt once the network is back");
  assert.deepStrictEqual(getSparkHealth().walletRebuildsPending, {});
});

test("ordinary errors only rebuild the wallet after several failed polls in a row", async () => {
  const builtBefore = wallets.length;
  chain.error = "DEADLINE_EXCEEDED";
  await _test.checkForTokenPayments();
  await _test.checkForTokenPayments();
  assert.strictEqual(_test.pinWallets.has(PIN), true, "kept after 2 failures");
  await _test.checkForTokenPayments();
  assert.strictEqual(_test.pinWallets.has(PIN), false, "dropped after 3");

  chain.error = null;
  await _test.checkForTokenPayments();
  assert.strictEqual(wallets.length, builtBefore + 1);
  assert.strictEqual(calls.dispensed.length, 1, "no payment, nothing more dispensed");
});

// A UUIDv7 transfer id sent at `ms`, like the ids Spark gives transfers.
const transferIdAt = (ms) => {
  const h = ms.toString(16).padStart(12, "0");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-7abc-8def-0123456789ab`;
};
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a transfer claimed late but sent before the pin was watched doesn't dispense; a new one does", async () => {
  const before = calls.dispensed.length;
  const wallet = _test.pinWallets.get(PIN);
  // 2026-11-09: a Lightning sale SDK 0.6.4 couldn't claim, claimed after the upgrade.
  wallet.emit("transfer:claimed", "01a1c28c-ee0c-79d4-8e0b-cdf8b54ce146", 2000n);
  await settle();
  assert.strictEqual(calls.dispensed.length, before, "old transfer: no late vend");

  wallet.emit("transfer:claimed", transferIdAt(Date.now() + 1000), 2000n);
  await settle();
  assert.deepStrictEqual(calls.dispensed.slice(before), [{ pin: PIN, currency: "sats" }], "new payment dispenses");

  // An id that isn't UUIDv7 can't be dated, so it's handled as before.
  await _test.checkForTokenPayments(); // poll resets the seen balance to the wallet's 0
  wallet.emit("transfer:claimed", "not-a-uuid", 2000n);
  await settle();
  assert.strictEqual(calls.dispensed.length, before + 2);
});

test("sats waiting to be claimed show in /health with when they were first seen", async () => {
  await _test.checkForTokenPayments();
  assert.deepStrictEqual(getSparkHealth().unclaimedSats, {});
  chain.incoming = 2000;
  await _test.checkForTokenPayments();
  const first = getSparkHealth().unclaimedSats[PIN];
  assert.strictEqual(first.sats, 2000);
  await sleep(5);
  chain.incoming = 4000;
  await _test.checkForTokenPayments();
  assert.deepStrictEqual(getSparkHealth().unclaimedSats[PIN], { sats: 4000, since: first.since }, "keeps the first time");
  chain.incoming = 0;
  await _test.checkForTokenPayments();
  assert.deepStrictEqual(getSparkHealth().unclaimedSats, {});
});

test("a paid Lightning invoice dispenses once, and the sats event for it does not dispense again", async () => {
  calls.dispensed.length = 0;
  calls.logged.length = 0;
  const inv = await _test.createLightningInvoice(PIN);
  assert.match(inv.invoice, /^lnbc2000n1/);
  assert.strictEqual(inv.amountSats, 2000);
  assert.strictEqual(getSparkHealth().lightningInvoices.open, 1);

  await _test.checkLightningInvoices();
  assert.deepStrictEqual(calls.dispensed, [], "unpaid: nothing dispensed");

  // Paid: the SSP transfers the sats to the pin wallet, which also fires transfer:claimed.
  chain.ln.set(inv.id, "TRANSFER_COMPLETED");
  _test.pinWallets.get(PIN).emit("transfer:claimed", "t1", 2000n);
  await _test.checkLightningInvoices();
  await _test.checkLightningInvoices();
  assert.deepStrictEqual(calls.dispensed, [{ pin: PIN, currency: "sats" }]);
  assert.deepStrictEqual(calls.logged, [{ pin: PIN, currency: "sats", amount: 2000, method: "lightning" }]);
  const health = getSparkHealth().lightningInvoices;
  assert.strictEqual(health.paid, 1);
  assert.strictEqual(health.open, 0);
});

test("unknown drinks and pins that aren't ready get no invoice", async () => {
  await assert.rejects(_test.createLightningInvoice(999), /not ready/);
});
