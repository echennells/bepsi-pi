// node --test test/lightning.test.js — the LNbits connection: heartbeat, dead-connection
// detection, reconnect backoff and /health, with a fake websocket and mocked clocks.
const test = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");
const { EventEmitter } = require("node:events");

class FakeWebSocket extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.pings = 0;
    this.terminated = false;
    FakeWebSocket.all.push(this);
  }

  ping() {
    this.pings++;
  }

  // The real ws emits "close" shortly after terminate(); the tests emit it themselves.
  terminate() {
    this.terminated = true;
  }
}
FakeWebSocket.all = [];
const latest = () => FakeWebSocket.all[FakeWebSocket.all.length - 1];

const calls = { dispense: [], log: [] };
const stubs = {
  ws: FakeWebSocket,
  "../machine": {
    dispenseFromPayments: (...args) => calls.dispense.push(args),
    logPayment: (...args) => calls.log.push(args),
  },
  "../payment-events": { notifyPaymentSuccess() {} },
  "../env": { LIGHTNING_LNBIT_URL: "wss://lnbits.example/api/v1/ws/secret-switch-id" },
};
const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  return Object.hasOwn(stubs, request) ? stubs[request] : realLoad.call(this, request, ...rest);
};

const S = 1000;

// A fresh listener (its state is module-level) on mocked timers and Date.
const startListener = (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.parse("2026-10-28T12:00:00Z") });
  FakeWebSocket.all = [];
  calls.dispense = [];
  calls.log = [];
  const file = require.resolve("../src/listeners/lightningL");
  delete require.cache[file];
  const lightning = require(file);
  lightning.startLightningListener();
  return lightning;
};

test("a connection that goes silent is dropped and reopened", (t) => {
  const lightning = startListener(t);
  const first = latest();
  assert.strictEqual(first.url, stubs["../env"].LIGHTNING_LNBIT_URL);
  first.emit("open");
  assert.strictEqual(lightning.getLightningHealth().connected, true);

  t.mock.timers.tick(60 * S);
  assert.strictEqual(first.pings, 2, "pings every 30 s");
  assert.strictEqual(first.terminated, false, "60 s of silence is still within the limit");

  t.mock.timers.tick(30 * S);
  assert.strictEqual(first.terminated, true, "90 s of silence drops the connection");
  assert.match(lightning.getLightningHealth().lastError.message, /no reply for 90s/);

  first.emit("close");
  const down = lightning.getLightningHealth();
  assert.strictEqual(down.connected, false);
  assert.strictEqual(down.disconnectedSince, Date.now());
  assert.strictEqual(down.reconnects, 1);

  t.mock.timers.tick(5 * S - 1);
  assert.strictEqual(FakeWebSocket.all.length, 1);
  t.mock.timers.tick(1);
  assert.strictEqual(FakeWebSocket.all.length, 2, "reconnects 5 s later");
  latest().emit("open");
  assert.strictEqual(lightning.getLightningHealth().connected, true);
  assert.strictEqual(lightning.getLightningHealth().disconnectedSince, null);
});

test("a connection LNbits keeps pinging stays up", (t) => {
  const lightning = startListener(t);
  const ws = latest();
  ws.emit("open");
  for (let i = 0; i < 30; i++) {
    t.mock.timers.tick(20 * S);
    ws.emit("ping");
  }
  assert.strictEqual(ws.terminated, false);
  assert.strictEqual(ws.pings, 20);
  assert.strictEqual(FakeWebSocket.all.length, 1);
  assert.strictEqual(lightning.getLightningHealth().lastHeardAt, Date.now());
});

test("our pings being answered is enough on its own", (t) => {
  startListener(t);
  const ws = latest();
  ws.emit("open");
  for (let i = 0; i < 10; i++) {
    t.mock.timers.tick(30 * S);
    ws.emit("pong");
  }
  assert.strictEqual(ws.terminated, false);
});

test("a payment dispenses, records the configured price, and counts as traffic", (t) => {
  process.env.LIGHTNING_PIN_516_AMOUNT = "2000";
  const lightning = startListener(t);
  const ws = latest();
  ws.emit("open");
  t.mock.timers.tick(70 * S);
  ws.emit("message", Buffer.from("516-1000"));
  assert.deepStrictEqual(calls.dispense, [["516", "sats"]]);
  assert.deepStrictEqual(calls.log, [["516", "sats", 2000, "lightning"]]);
  const h = lightning.getLightningHealth();
  assert.strictEqual(h.lastPaymentPin, "516");
  assert.strictEqual(h.lastPaymentAt, Date.now());

  t.mock.timers.tick(30 * S);
  assert.strictEqual(ws.terminated, false, "the payment reset the silence timer");
});

test("reconnects back off while LNbits is unreachable and reset after a stable connection", (t) => {
  const lightning = startListener(t);
  for (const seconds of [5, 10, 20, 40, 60, 60]) {
    const ws = latest();
    ws.emit("error", new Error("getaddrinfo EAI_AGAIN ln.example"));
    ws.emit("close");
    t.mock.timers.tick(seconds * S - 1);
    assert.strictEqual(latest(), ws, `no retry before ${seconds} s`);
    t.mock.timers.tick(1);
    assert.notStrictEqual(latest(), ws, `retry after ${seconds} s`);
  }
  const h = lightning.getLightningHealth();
  assert.strictEqual(h.reconnects, 6);
  assert.strictEqual(h.lastError.message, "getaddrinfo EAI_AGAIN ln.example");
  assert.strictEqual(h.disconnectedSince, Date.parse("2026-10-28T12:00:00Z"), "down since the first failure");

  const stable = latest();
  stable.emit("open");
  t.mock.timers.tick(61 * S);
  stable.emit("close");
  t.mock.timers.tick(5 * S);
  assert.notStrictEqual(latest(), stable, "back to a 5 s retry");
});

test("/health shows the LNbits host but not the websocket id", (t) => {
  const lightning = startListener(t);
  const h = lightning.getLightningHealth();
  assert.strictEqual(h.host, "lnbits.example");
  assert.strictEqual(h.connected, false);
  assert.doesNotMatch(JSON.stringify(h), /secret-switch-id/);
});
