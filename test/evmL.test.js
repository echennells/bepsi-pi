// node --test test/  — the EVM listener against a fake RPC; no network, GPIO or ledger.
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

// Stand-ins for the GPIO/ledger module, installed before the listener loads it.
const calls = { dispensed: [], logged: [] };
const machinePath = path.join(__dirname, "..", "src", "machine.js");
require.cache[machinePath] = {
  id: machinePath,
  filename: machinePath,
  loaded: true,
  exports: {
    dispenseFromPayments: async (pin, currency) => calls.dispensed.push({ pin, currency }),
    logPayment: (pin, currency, amount, method) => calls.logged.push({ pin, currency, amount, method }),
  },
};
process.env.PAYMENT_ADDRESS = process.env.PAYMENT_ADDRESS || "0xdcFec2D0A98160ed5E4D10b6e1e21469d0B5e609";

const { ethers } = require("ethers");
const { _test } = require("../src/listeners/evmL");
const LAG = _test.HEAD_LAG_BLOCKS;

const PAY_TO = "0x00000000000000000000000000000000000000bb";
const USDC = "0x00000000000000000000000000000000000000a1";
const USDT = "0x00000000000000000000000000000000000000a2";
const TRANSFER = ethers.utils.id("Transfer(address,address,uint256)");
const hex = (n) => "0x" + n.toString(16);
const pad = (a) => ethers.utils.hexZeroPad(a, 32).toLowerCase();

const network = () => ({
  name: "Testnet",
  implementation: "EVM",
  rpc: "https://rpc-a.example/v2/SECRETKEY123",
  rpcFallbacks: ["https://rpc-b.example"],
  stablecoins: [
    { symbol: "USDC", decimals: 6, address: USDC },
    { symbol: "USDT", decimals: 6, address: USDT },
  ],
});

// A minimal JSON-RPC chain: blocks are 2 s apart and the head was mined just now.
const fakeChain = (opts = {}) => {
  const chain = {
    head: 1000,
    logs: [],
    fail: null,
    maxRange: Infinity,
    requests: [],
    filters: [],
    archivedBelowDepth: null,
    requireAddress: false,
    blockTime: null,
    rateLimitLogs: false,
    rangeMessage: null,
    ...opts,
  };
  chain.provider = {
    send: async (method, params) => {
      chain.requests.push(method);
      if (chain.fail) throw chain.fail;
      if (method === "eth_blockNumber") return hex(chain.head);
      if (method === "eth_getBlockByNumber") {
        const n = parseInt(params[0], 16);
        const t = chain.blockTime ? chain.blockTime(n) : Math.floor(Date.now() / 1000) - (chain.head - n) * 2;
        return { number: params[0], timestamp: hex(t) };
      }
      if (method === "eth_getLogs") {
        const f = params[0];
        chain.filters.push(f);
        if (chain.requireAddress && f.address === undefined) {
          const e = new Error("processing response error");
          e.code = "SERVER_ERROR";
          e.body = JSON.stringify({ error: { code: -32701, message: "Please specify an address in your request or, to remove restrictions, order a dedicated full node" } });
          throw e;
        }
        if (Array.isArray(f.address)) {
          const e = new Error("processing response error");
          e.code = "SERVER_ERROR";
          e.body = JSON.stringify({ error: { code: -32602, message: "Invalid params" } });
          throw e;
        }
        if (chain.rateLimitLogs) {
          // What rpc.hyperliquid.xyz answered every eth_getLogs with on 2026-12-10.
          const e = new Error("processing response error");
          e.code = "SERVER_ERROR";
          e.body = JSON.stringify({ error: { code: -32005, message: "rate limited" } });
          throw e;
        }
        const from = parseInt(f.fromBlock, 16);
        const to = parseInt(f.toBlock, 16);
        if (chain.archivedBelowDepth !== null && from < chain.head - chain.archivedBelowDepth) {
          const e = new Error("processing response error");
          e.code = "SERVER_ERROR";
          e.body = JSON.stringify({ error: { code: -32603, message: "More than 3000 archived blocks queried in one day" } });
          throw e;
        }
        if (to - from + 1 > chain.maxRange) {
          const e = new Error("processing response error");
          e.code = "SERVER_ERROR";
          e.body = chain.rangeMessage
            ? JSON.stringify({ error: { code: 35, message: chain.rangeMessage } })
            : JSON.stringify({ error: { code: -32602, message: `query exceeds max block range ${chain.maxRange}` } });
          throw e;
        }
        return chain.logs.filter((l) => {
          const n = parseInt(l.blockNumber, 16);
          return (f.address === undefined || l.address === f.address) && n >= from && n <= to && l.topics[2] === f.topics[2];
        });
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  return chain;
};

let txCounter = 0;
const transfer = (token, block, units) => ({
  address: token,
  topics: [TRANSFER, pad("0x00000000000000000000000000000000000000cc"), pad(PAY_TO)],
  data: ethers.utils.hexZeroPad(ethers.BigNumber.from(units).toHexString(), 32),
  blockNumber: hex(block),
  transactionHash: "0x" + String(++txCounter).padStart(64, "0"),
  logIndex: "0x0",
  removed: false,
});

const keyed401 = () => {
  const e = new Error(
    'bad response (status=401, headers={}, body="unauthorized", requestBody="{}", requestMethod="POST", url="https://rpc-a.example/v2/SECRETKEY123", code=SERVER_ERROR, version=web/5.7.1)',
  );
  e.code = "SERVER_ERROR";
  e.status = 401;
  e.reason = "bad response";
  return e;
};

// providers: url -> fake provider. A URL without one behaves like an unreachable RPC.
const setup = (providers) => {
  calls.dispensed.length = 0;
  calls.logged.length = 0;
  const unreachable = { send: async () => { throw Object.assign(new Error("connect ECONNREFUSED"), { code: "NETWORK_ERROR" }); } };
  _test.setProviderFactory((url) => providers[url] || unreachable);
  return _test.createWatcher(network(), PAY_TO);
};

test("only payments made after startup dispense", async () => {
  const a = fakeChain({ head: 1000 });
  a.logs.push(transfer(USDC, 990, 1_000_001));
  const w = setup({ "https://rpc-a.example/v2/SECRETKEY123": a.provider });
  await _test.tick(w);
  assert.strictEqual(w.cursor, 1000 - LAG);
  assert.strictEqual(calls.dispensed.length, 0);
  assert.strictEqual(w.health.ok, true);
});

test("a new payment dispenses the selected pin once and is logged as evm", async () => {
  const a = fakeChain({ head: 1000 });
  const w = setup({ "https://rpc-a.example/v2/SECRETKEY123": a.provider });
  await _test.tick(w);
  a.head = 1010;
  a.logs.push(transfer(USDT, 1005, 1_000_002)); // 1.000002 USDT -> selection 2 -> pin 517
  await _test.tick(w);
  assert.deepStrictEqual(calls.dispensed, [{ pin: 517, currency: "USDT" }]);
  assert.deepStrictEqual(calls.logged, [{ pin: 517, currency: "USDT", amount: 1.000002, method: "evm" }]);
  // A rescan of the same blocks must not dispense again.
  w.cursor = 1000;
  await _test.tick(w);
  assert.strictEqual(calls.dispensed.length, 1);
  assert.ok(w.health.lastPaymentAt);
});

test("two payments of the same amount in different transactions both dispense", async () => {
  const a = fakeChain({ head: 1000 });
  const w = setup({ "https://rpc-a.example/v2/SECRETKEY123": a.provider });
  await _test.tick(w);
  a.head = 1010;
  a.logs.push(transfer(USDC, 1005, 1_000_003), transfer(USDC, 1005, 1_000_003)); // selection 3 -> pin 518
  await _test.tick(w);
  assert.deepStrictEqual(calls.dispensed, [{ pin: 518, currency: "USDC" }, { pin: 518, currency: "USDC" }]);
});

test("one eth_getLogs per block range, for transfers to us of any token", async () => {
  const a = fakeChain({ head: 1000 });
  const w = setup({ "https://rpc-a.example/v2/SECRETKEY123": a.provider });
  await _test.tick(w);
  a.head = 1003;
  a.logs.push(transfer("0x00000000000000000000000000000000000000ff", 1001, 5_000_000)); // not our token
  await _test.tick(w);
  assert.strictEqual(w.health.ok, true);
  assert.strictEqual(a.filters.length, 1);
  assert.strictEqual(a.filters[0].address, undefined);
  assert.strictEqual(calls.dispensed.length, 0);
});

test("an RPC block-range cap shrinks the query instead of failing the poll", async () => {
  const a = fakeChain({ head: 1000, maxRange: 100 });
  const w = setup({ "https://rpc-a.example/v2/SECRETKEY123": a.provider });
  await _test.tick(w);
  a.head = 1600;
  a.logs.push(transfer(USDC, 1400, 1_000_001));
  // Several polls may be needed while the range settles under the cap.
  for (let i = 0; i < 5 && w.cursor < a.head - LAG; i++) await _test.tick(w);
  assert.strictEqual(w.cursor, 1600 - LAG);
  assert.strictEqual(w.health.consecutiveFailures, 0);
  assert.ok(w.rangeCap <= 100, `rangeCap ${w.rangeCap}`);
  assert.deepStrictEqual(calls.dispensed, [{ pin: 516, currency: "USDC" }]);
});

test("dRPC's free-plan cap ('ranges over 100 blocks are not supported') shrinks the query; it is not taken for a rate limit", async () => {
  const a = fakeChain({ head: 1000, maxRange: 100, rangeMessage: "ranges over 100 blocks are not supported on free plan" });
  const w = setup({ "https://rpc-a.example/v2/SECRETKEY123": a.provider });
  await _test.tick(w);
  a.head = 1300;
  a.logs.push(transfer(USDC, 1250, 1_000_001));
  for (let i = 0; i < 5 && w.cursor < a.head - LAG; i++) await _test.tick(w);
  assert.strictEqual(w.cursor, 1300 - LAG);
  assert.strictEqual(w.health.consecutiveFailures, 0);
  assert.ok(w.rangeCap <= 100, `rangeCap ${w.rangeCap}`);
  assert.deepStrictEqual(calls.dispensed, [{ pin: 516, currency: "USDC" }]);
});

test("a rate-limited RPC fails the poll at once instead of retrying smaller ranges, and the backup takes over (Hyperliquid, 2026-12-10)", async () => {
  const a = fakeChain({ head: 1000 });
  const b = fakeChain({ head: 1000 });
  const w = setup({ "https://rpc-a.example/v2/SECRETKEY123": a.provider, "https://rpc-b.example": b.provider });
  await _test.tick(w);
  a.head = 1010;
  b.head = 1010;
  a.rateLimitLogs = true;
  const rangeBefore = w.range;
  const filtersBefore = a.filters.length;
  let delay = await _test.tick(w);
  assert.strictEqual(w.health.ok, false);
  assert.strictEqual(a.filters.length, filtersBefore + 1, "one eth_getLogs, not a shrinking series");
  assert.strictEqual(w.range, rangeBefore, "the range is left alone");
  assert.match(w.health.lastPollError.message, /rate limited/);
  delay = await _test.tick(w, delay);
  assert.strictEqual(w.health.rpcHost, "rpc-b.example");
  assert.strictEqual(a.filters.length, filtersBefore + 2);
  // Paid while the first choice was refusing: the backup finds it.
  b.logs.push(transfer(USDC, 1005, 1_000_001));
  await _test.tick(w, delay);
  assert.strictEqual(w.health.ok, true);
  assert.deepStrictEqual(calls.dispensed, [{ pin: 516, currency: "USDC" }]);
});

test("a failing RPC is reported without its key, the fallback takes over, and the gap is caught up", async () => {
  const a = fakeChain({ head: 1000 });
  const b = fakeChain({ head: 1000 });
  const w = setup({ "https://rpc-a.example/v2/SECRETKEY123": a.provider, "https://rpc-b.example": b.provider });
  await _test.tick(w);
  a.fail = keyed401();
  let delay = await _test.tick(w);
  assert.strictEqual(w.health.ok, false);
  assert.strictEqual(w.health.consecutiveFailures, 1);
  assert.ok(delay > 15000, "backs off");
  const msg = w.health.lastPollError.message;
  assert.match(msg, /HTTP 401/);
  assert.ok(!msg.includes("SECRETKEY123") && !msg.includes("rpc-a.example"), msg);
  assert.strictEqual(w.health.lastPollError.rpcHost, "rpc-a.example");
  delay = await _test.tick(w, delay);
  assert.strictEqual(w.health.consecutiveFailures, 2);
  assert.strictEqual(w.health.rpcHost, "rpc-b.example");
  assert.strictEqual(w.health.rpcSwitches, 1);
  // Paid during the outage, a minute ago: still dispensed once the fallback answers.
  b.head = 1030;
  b.logs.push(transfer(USDC, 1001, 1_000_001));
  await _test.tick(w, delay);
  assert.strictEqual(w.health.ok, true);
  assert.strictEqual(w.health.consecutiveFailures, 0);
  assert.strictEqual(w.health.lastPollError, null);
  assert.deepStrictEqual(calls.dispensed, [{ pin: 516, currency: "USDC" }]);
});

test("a payment found long after it was made is reported, not dispensed", async () => {
  const a = fakeChain({ head: 1000 });
  const w = setup({ "https://rpc-a.example/v2/SECRETKEY123": a.provider });
  await _test.tick(w);
  a.head = 1500;
  a.blockTime = (n) => Math.floor(Date.now() / 1000) - (n === 1100 ? 25 * 60 : 0);
  a.logs.push(transfer(USDC, 1100, 1_000_001));
  await _test.tick(w);
  assert.strictEqual(calls.dispensed.length, 0);
  assert.strictEqual(calls.logged.length, 0);
  assert.strictEqual(w.health.latePayments.length, 1);
  const late = w.health.latePayments[0];
  assert.strictEqual(late.symbol, "USDC");
  assert.strictEqual(late.amount, "1.000001");
  assert.ok(late.at - late.paidAt >= 25 * 60 * 1000);
});

test("a failed block lookup leaves the payment to be retried, not skipped", async () => {
  const a = fakeChain({ head: 1000 });
  const w = setup({ "https://rpc-a.example/v2/SECRETKEY123": a.provider });
  await _test.tick(w);
  a.head = 1010;
  a.logs.push(transfer(USDC, 1005, 1_000_001));
  const send = a.provider.send;
  a.provider.send = async (m, p) => {
    if (m === "eth_getBlockByNumber") throw new Error("timeout");
    return send(m, p);
  };
  await _test.tick(w);
  assert.strictEqual(w.health.ok, false);
  assert.strictEqual(w.cursor, 1000 - LAG);
  a.provider.send = send;
  await _test.tick(w);
  assert.deepStrictEqual(calls.dispensed, [{ pin: 516, currency: "USDC" }]);
});

test("blocks within HEAD_LAG_BLOCKS of the head wait for the next poll", async () => {
  const a = fakeChain({ head: 1000 });
  const w = setup({ "https://rpc-a.example/v2/SECRETKEY123": a.provider });
  await _test.tick(w);
  a.head = 1010;
  a.logs.push(transfer(USDC, 1010, 1_000_001)); // in the newest block
  await _test.tick(w);
  assert.strictEqual(calls.dispensed.length, 0);
  assert.strictEqual(w.cursor, 1010 - LAG);
  a.head = 1012;
  await _test.tick(w);
  assert.deepStrictEqual(calls.dispensed, [{ pin: 516, currency: "USDC" }]);
});

test("after an outage, catch-up goes back at most 10 minutes and the rest is reported", async (t) => {
  // A frozen clock: one millisecond passing between setting cursorAt and the poll shrinks
  // the kept window by a block, which failed this test every time on the Pi.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const a = fakeChain({ head: 1000 }); // blocks 2 s apart
  const w = setup({ "https://rpc-a.example/v2/SECRETKEY123": a.provider });
  await _test.tick(w);
  // Down for 30 minutes: 900 blocks went by.
  w.cursorAt = Date.now() - 30 * 60 * 1000;
  a.head = 1000 + 900;
  a.logs.push(transfer(USDC, 1100, 1_000_001)); // ~27 min ago: in the skipped part
  a.logs.push(transfer(USDT, 1880, 1_000_003)); // ~40 s ago: caught up and dispensed
  for (let i = 0; i < 5 && w.cursor < a.head - LAG; i++) await _test.tick(w);
  assert.strictEqual(w.health.ok, true);
  assert.strictEqual(w.health.skippedRanges.length, 1);
  const skip = w.health.skippedRanges[0];
  assert.strictEqual(skip.fromBlock, 1000 - LAG + 1);
  assert.strictEqual(skip.toBlock, 1898 - 300); // the newest 10 of 30 minutes are kept
  assert.match(skip.reason, /more than 10 min behind/);
  assert.ok(skip.toTime - skip.fromTime >= 19 * 60 * 1000, "about 20 minutes skipped");
  assert.deepStrictEqual(calls.dispensed, [{ pin: 518, currency: "USDT" }]);
  assert.strictEqual(w.health.latePayments.length, 0);
  assert.strictEqual(w.cursor, 1898);
});

test("an RPC that refuses older blocks (Hyperliquid's archive quota) is skipped past, not retried forever", async () => {
  const a = fakeChain({ head: 1000, archivedBelowDepth: 100 });
  const w = setup({ "https://rpc-a.example/v2/SECRETKEY123": a.provider });
  await _test.tick(w);
  a.head = 1200; // 200 blocks later, within 10 minutes, but older blocks count as archived
  a.logs.push(transfer(USDC, 1180, 1_000_001));
  await _test.tick(w);
  assert.strictEqual(w.health.ok, true);
  assert.strictEqual(w.health.skippedRanges.length, 1);
  assert.match(w.health.skippedRanges[0].reason, /archived/);
  assert.strictEqual(w.health.skippedRanges[0].toBlock, 1198 - 50);
  assert.deepStrictEqual(calls.dispensed, [{ pin: 516, currency: "USDC" }]);
  assert.strictEqual(w.cursor, 1198);
});

test("an RPC that insists on a token address (publicnode) gets one query per token instead", async () => {
  const a = fakeChain({ head: 1000, requireAddress: true });
  const w = setup({ "https://rpc-a.example/v2/SECRETKEY123": a.provider });
  await _test.tick(w);
  a.head = 1010;
  a.logs.push(transfer(USDT, 1005, 1_000_004)); // selection 4 -> pin 524
  await _test.tick(w);
  assert.strictEqual(w.health.ok, true);
  assert.strictEqual(w.health.consecutiveFailures, 0);
  assert.strictEqual(w.perToken, true);
  assert.deepStrictEqual(calls.dispensed, [{ pin: 524, currency: "USDT" }]);
});


// Puts a watcher on its backup (rpc-b) the way an outage of rpc-a does.
const failOverToB = async (w, a) => {
  await _test.tick(w);
  a.fail = keyed401();
  await _test.tick(w);
  await _test.tick(w);
  assert.strictEqual(w.health.rpcHost, "rpc-b.example");
  await _test.tick(w); // a good poll on the backup
  assert.strictEqual(w.health.consecutiveFailures, 0);
};

test("a backup RPC hands back to the first choice once that works again (2026-11-28 outage left three chains on dRPC)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const a = fakeChain({ head: 1000 });
  const b = fakeChain({ head: 1000 });
  const w = setup({ "https://rpc-a.example/v2/SECRETKEY123": a.provider, "https://rpc-b.example": b.provider });
  await failOverToB(w, a);
  const leftAt = w.health.onBackupSince;
  assert.ok(leftAt, "onBackupSince set when the poll leaves the first choice");
  a.fail = null;
  // Not yet: the first choice is only retried every FIRST_CHOICE_RETRY_MS.
  t.mock.timers.tick(_test.FIRST_CHOICE_RETRY_MS - 1000);
  const before = a.requests.length;
  await _test.tick(w);
  assert.strictEqual(a.requests.length, before);
  assert.strictEqual(w.health.rpcHost, "rpc-b.example");
  t.mock.timers.tick(1000);
  a.head = 1020;
  b.head = 1020;
  a.logs.push(transfer(USDC, 1015, 1_000_001));
  await _test.tick(w);
  assert.strictEqual(w.health.rpcHost, "rpc-a.example");
  assert.strictEqual(w.health.onBackupSince, null);
  assert.strictEqual(w.health.ok, true);
  assert.strictEqual(w.health.rpcSwitches, 1, "a planned return isn't counted as a failure switch");
  assert.deepStrictEqual(calls.dispensed, [{ pin: 516, currency: "USDC" }]);
});

test("a first choice that is still down costs one request, not a failed poll", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const a = fakeChain({ head: 1000 });
  const b = fakeChain({ head: 1000 });
  const w = setup({ "https://rpc-a.example/v2/SECRETKEY123": a.provider, "https://rpc-b.example": b.provider });
  await failOverToB(w, a);
  const leftAt = w.health.onBackupSince;
  t.mock.timers.tick(_test.FIRST_CHOICE_RETRY_MS);
  const aBefore = a.requests.length;
  const bBefore = b.requests.length;
  b.head = 1010;
  b.logs.push(transfer(USDC, 1005, 1_000_001));
  const delay = await _test.tick(w);
  assert.strictEqual(a.requests.length, aBefore + 1, "one request to the first choice");
  assert.ok(b.requests.length > bBefore, "the backup still polled this round");
  assert.strictEqual(w.health.rpcHost, "rpc-b.example");
  assert.strictEqual(w.health.ok, true);
  assert.strictEqual(w.health.consecutiveFailures, 0);
  assert.strictEqual(w.health.lastPollError, null);
  assert.strictEqual(w.health.onBackupSince, leftAt, "still counts from when it first left");
  assert.strictEqual(delay, 15000, "normal poll interval, no backoff");
  assert.deepStrictEqual(calls.dispensed, [{ pin: 516, currency: "USDC" }], "payments on the backup still dispense");
  // And it waits another FIRST_CHOICE_RETRY_MS before asking again.
  await _test.tick(w);
  assert.strictEqual(a.requests.length, aBefore + 1);
});

test("a watcher on its first choice never makes extra requests", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const a = fakeChain({ head: 1000 });
  const b = fakeChain({ head: 1000 });
  const w = setup({ "https://rpc-a.example/v2/SECRETKEY123": a.provider, "https://rpc-b.example": b.provider });
  await _test.tick(w);
  t.mock.timers.tick(_test.FIRST_CHOICE_RETRY_MS * 3);
  await _test.tick(w);
  assert.strictEqual(b.requests.length, 0);
  assert.strictEqual(a.requests.length, 2, "one eth_blockNumber per poll, nothing extra");
  assert.strictEqual(w.health.onBackupSince, null);
});

// ---------------------------------------------------------------- websocket subscription
const { EventEmitter } = require("node:events");
const HEARTBEAT_MS = require("../src/resilient-socket").DEFAULTS.heartbeatMs;

let sockets = [];
class FakeSocket extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.sent = [];
    this.terminated = false;
    sockets.push(this);
  }

  send(s) {
    this.sent.push(JSON.parse(s));
  }

  // The real ws emits "close" shortly after terminate(); the tests emit it themselves.
  terminate() {
    this.terminated = true;
  }
}
const message = (sock, obj) => sock.emit("message", Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...obj })));
const reply = (sock, id, result) => message(sock, { id, result });
const push = (sock, subscription, log) => message(sock, { method: "eth_subscription", params: { subscription, result: log } });
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
// Opens the socket and accepts every eth_subscribe; returns the subscription id per token.
const openAndSubscribe = (sock) => {
  sock.emit("open");
  const ids = {};
  for (const m of sock.sent.filter((s) => s.method === "eth_subscribe")) {
    ids[m.params[1].address] = `0xsub${m.id}`;
    reply(sock, m.id, ids[m.params[1].address]);
  }
  return ids;
};
const WSS_A = "wss://ws-a.example/v2/SECRETKEY123";
const WSS_B = "wss://ws-b.example";
const setupSubscription = (t, providers = {}) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  sockets = [];
  _test.setSocketFactory((url) => new FakeSocket(url));
  const w = setup(providers);
  // setup() builds a watcher without websockets; this one has two.
  const ws = _test.createWatcher({ ...network(), wss: [WSS_A, WSS_B] }, PAY_TO);
  _test.runSubscription(ws);
  assert.strictEqual(w.health.subscription, null, "no websocket configured, no subscription");
  return ws;
};

test("a pushed payment dispenses at once, and the poll later skips it", async (t) => {
  const a = fakeChain({ head: 1000 });
  const w = setupSubscription(t, { "https://rpc-a.example/v2/SECRETKEY123": a.provider });
  await _test.tick(w);
  const sock = sockets[0];
  assert.strictEqual(sock.url, WSS_A);
  const ids = openAndSubscribe(sock);
  const subs = sock.sent.filter((m) => m.method === "eth_subscribe");
  assert.deepStrictEqual(subs.map((m) => m.params[1].address), [USDC, USDT], "one subscription per token");
  assert.deepStrictEqual(subs[0].params[1].topics, [TRANSFER, null, pad(PAY_TO)]);
  assert.strictEqual(w.health.subscription.connected, true);
  assert.strictEqual(w.health.subscription.host, "ws-a.example");
  assert.doesNotMatch(JSON.stringify(w.health), /SECRETKEY123/);

  const log = transfer(USDC, 1001, 1_000_003); // selection 3 -> pin 518
  a.logs.push(log);
  push(sock, ids[USDC], log);
  await flush();
  assert.deepStrictEqual(calls.dispensed, [{ pin: 518, currency: "USDC" }]);
  assert.ok(!a.requests.includes("eth_getBlockByNumber"), "no RPC round trip before dispensing");

  a.head = 1010;
  await _test.tick(w);
  assert.strictEqual(calls.dispensed.length, 1);
  assert.deepStrictEqual(w.health.paymentsFirstSeenBy, { subscription: 1, poll: 0 });
  assert.strictEqual(sock.terminated, false);
});

test("a payment pushed while the poll is handling it dispenses once", async (t) => {
  const a = fakeChain({ head: 1000 });
  let blocked = false;
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const slow = {
    send: async (method, params) => {
      if (method === "eth_getBlockByNumber") {
        blocked = true;
        await gate;
      }
      return a.provider.send(method, params);
    },
  };
  const w = setupSubscription(t, { "https://rpc-a.example/v2/SECRETKEY123": slow });
  await _test.tick(w);
  const sock = sockets[0];
  const ids = openAndSubscribe(sock);
  const log = transfer(USDT, 1001, 1_000_002);
  a.logs.push(log);
  a.head = 1010;
  const polling = _test.tick(w);
  while (!blocked) await flush();
  push(sock, ids[USDT], log);
  await flush();
  release();
  await polling;
  assert.deepStrictEqual(calls.dispensed, [{ pin: 517, currency: "USDT" }]);
  assert.deepStrictEqual(w.health.paymentsFirstSeenBy, { subscription: 0, poll: 1 });
  assert.strictEqual(sock.terminated, false, "the payment predates the subscription, so it wasn't missed");
});

test("one payment that the two RPCs report differently dispenses once (2026-10-31 double vend)", async (t) => {
  const a = fakeChain({ head: 1000 });
  const w = setupSubscription(t, { "https://rpc-a.example/v2/SECRETKEY123": a.provider });
  await _test.tick(w);
  const sock = sockets[0];
  const ids = openAndSubscribe(sock);
  const hash = "0x77a84fcd" + "0".repeat(56);
  const polled = { ...transfer(USDC, 1001, 3_000_006), transactionHash: hash, logIndex: "0xe" }; // selection 6 -> pin 528
  // The subscription's RPC numbers and spells the same transfer differently.
  push(sock, ids[USDC], { ...polled, transactionHash: hash.toUpperCase().replace("0X", "0x"), logIndex: "0x3", data: hex(3_000_006) });
  await flush();
  assert.deepStrictEqual(calls.dispensed, [{ pin: 528, currency: "USDC" }]);

  a.logs.push(polled);
  a.head = 1010;
  await _test.tick(w);
  assert.strictEqual(calls.dispensed.length, 1);
  assert.deepStrictEqual(w.health.paymentsFirstSeenBy, { subscription: 1, poll: 0 });
  assert.strictEqual(sock.terminated, false, "the subscription had it, so it isn't dropped as having missed it");
});

test("a reorged-out log is ignored", async (t) => {
  const w = setupSubscription(t);
  const sock = sockets[0];
  const ids = openAndSubscribe(sock);
  push(sock, ids[USDC], { ...transfer(USDC, 1001, 1_000_001), removed: true });
  await flush();
  assert.strictEqual(calls.dispensed.length, 0);
});

test("a socket that goes quiet is dropped and reopened", (t) => {
  const w = setupSubscription(t);
  const first = sockets[0];
  openAndSubscribe(first);
  t.mock.timers.tick(HEARTBEAT_MS);
  assert.ok(first.sent.some((m) => m.method === "eth_blockNumber"), "heartbeat asks for the head");
  t.mock.timers.tick(HEARTBEAT_MS * 2);
  assert.strictEqual(first.terminated, true);
  assert.match(w.health.subscription.lastError.message, /no reply for 90s/);
  first.emit("close");
  assert.strictEqual(w.health.subscription.connected, false);
  assert.strictEqual(w.health.subscription.disconnectedSince, Date.now());
  t.mock.timers.tick(5 * 1000);
  assert.strictEqual(sockets.length, 2, "reconnects 5 s later");
  assert.strictEqual(sockets[1].url, WSS_A, "a connection that lasted stays on the same RPC");
  openAndSubscribe(sockets[1]);
  assert.strictEqual(w.health.subscription.connected, true);
  assert.strictEqual(w.health.subscription.disconnectedSince, null);
});

test("a backend whose head stops moving is dropped; a moving head is fine", (t) => {
  const w = setupSubscription(t);
  const sock = sockets[0];
  openAndSubscribe(sock);
  const answerHeartbeats = (count, headFor) => {
    for (let i = 0; i < count && !sock.terminated; i++) {
      t.mock.timers.tick(HEARTBEAT_MS);
      if (!sock.terminated) reply(sock, sock.sent[sock.sent.length - 1].id, hex(headFor(i)));
    }
  };
  answerHeartbeats(10, (i) => 1000 + i);
  assert.strictEqual(sock.terminated, false);
  answerHeartbeats(10, () => 2000);
  assert.strictEqual(sock.terminated, true);
  assert.match(w.health.subscription.lastError.message, /head stuck at block 2000/);
});

test("a refused subscription moves to the next RPC and backs off", (t) => {
  const w = setupSubscription(t);
  const first = sockets[0];
  first.emit("open");
  const ask = first.sent.find((m) => m.method === "eth_subscribe");
  message(first, { id: ask.id, error: { code: -32601, message: "Method not found" } });
  assert.strictEqual(first.terminated, true);
  assert.match(w.health.subscription.lastError.message, /subscribe USDC refused: Method not found/);
  first.emit("close");
  t.mock.timers.tick(5 * 1000);
  assert.strictEqual(sockets[1].url, WSS_B);
  assert.strictEqual(w.health.subscription.host, "ws-b.example");
  sockets[1].emit("error", new Error("Unexpected server response: 405"));
  sockets[1].emit("close");
  t.mock.timers.tick(10 * 1000 - 1);
  assert.strictEqual(sockets.length, 2, "second retry waits 10 s");
  t.mock.timers.tick(1);
  assert.strictEqual(sockets[2].url, WSS_A);
  assert.strictEqual(w.health.subscription.reconnects, 2);
  assert.match(w.health.subscription.lastError.message, /405/);
});

test("a connection that lasted on the backup RPC reconnects to the first choice when it closes", (t) => {
  const w = setupSubscription(t);
  const first = sockets[0];
  first.emit("open");
  const ask = first.sent.find((m) => m.method === "eth_subscribe");
  message(first, { id: ask.id, error: { code: -32005, message: "rate limited" } });
  first.emit("close");
  t.mock.timers.tick(5 * 1000);
  const backup = sockets[1];
  assert.strictEqual(backup.url, WSS_B);
  openAndSubscribe(backup);
  assert.strictEqual(w.health.subscription.connected, true);
  assert.strictEqual(w.health.subscription.host, "ws-b.example");
  assert.strictEqual(w.health.subscription.firstChoiceHost, "ws-a.example");
  // Lasts past stableMs (60 s, inside the 75 s silence limit), then the server closes it.
  t.mock.timers.tick(61 * 1000);
  assert.strictEqual(backup.terminated, false);
  backup.emit("close", 1006, Buffer.alloc(0));
  t.mock.timers.tick(5 * 1000);
  assert.strictEqual(sockets.length, 3, "reconnects after the reset 5 s backoff");
  assert.strictEqual(sockets[2].url, WSS_A, "back to the first choice");
  openAndSubscribe(sockets[2]);
  assert.strictEqual(w.health.subscription.host, "ws-a.example");
});

test("the poll finding a payment the subscription never pushed drops the subscription", async (t) => {
  const a = fakeChain({ head: 1000 });
  const w = setupSubscription(t, { "https://rpc-a.example/v2/SECRETKEY123": a.provider });
  await _test.tick(w);
  const sock = sockets[0];
  openAndSubscribe(sock);
  t.mock.timers.tick(60 * 1000);
  a.head = 1040;
  a.logs.push(transfer(USDC, 1035, 1_000_001)); // made 10 s ago, 50 s after we subscribed
  await _test.tick(w);
  assert.deepStrictEqual(calls.dispensed, [{ pin: 516, currency: "USDC" }]);
  assert.deepStrictEqual(w.health.paymentsFirstSeenBy, { subscription: 0, poll: 1 });
  assert.strictEqual(sock.terminated, true);
  assert.match(w.health.subscription.lastError.message, /missed a payment the poll found/);
});

const READY_MS = require("../src/resilient-socket").DEFAULTS.readyTimeoutMs;

test("a half-confirmed subscription is dropped, names the missing token, and the next RPC gets a turn", (t) => {
  const w = setupSubscription(t);
  const first = sockets[0];
  first.emit("open");
  const asks = first.sent.filter((m) => m.method === "eth_subscribe");
  reply(first, asks[0].id, "0xsub1"); // USDC confirmed; USDT never answered (2026-11-17 Arbitrum)
  t.mock.timers.tick(READY_MS - 1);
  assert.strictEqual(first.terminated, false);
  assert.strictEqual(w.health.subscription.connected, false);
  t.mock.timers.tick(1);
  assert.strictEqual(first.terminated, true);
  assert.match(
    w.health.subscription.lastError.message,
    /^not ready 30s after opening: 1 of 2 subscriptions confirmed, no reply for USDT$/,
  );
  first.emit("close", 1006, Buffer.alloc(0));
  assert.match(w.health.subscription.lastError.message, /no reply for USDT$/, "the drop's reason, not the close code");
  t.mock.timers.tick(5 * 1000);
  assert.strictEqual(sockets[1].url, WSS_B, "it never got ready, so the other RPC is tried");
  openAndSubscribe(sockets[1]);
  assert.strictEqual(w.health.subscription.connected, true);
});

test("a server that hands out the same subscription id twice still gets ready", (t) => {
  const w = setupSubscription(t);
  const sock = sockets[0];
  sock.emit("open");
  for (const m of sock.sent.filter((s) => s.method === "eth_subscribe")) reply(sock, m.id, "0xsame");
  assert.strictEqual(w.health.subscription.connected, true);
  t.mock.timers.tick(READY_MS);
  assert.strictEqual(sock.terminated, false);
});

test("an error reply that matches no request is named as such", (t) => {
  const w = setupSubscription(t);
  const sock = sockets[0];
  openAndSubscribe(sock);
  message(sock, { id: null, error: { code: -32603, message: "Internal error" } });
  assert.strictEqual(sock.terminated, true);
  assert.strictEqual(
    w.health.subscription.lastError.message,
    "server error not tied to a request we sent (id null): Internal error",
  );
});

test("a subscribe answered without an id is treated as refused", (t) => {
  const w = setupSubscription(t);
  const sock = sockets[0];
  sock.emit("open");
  const ask = sock.sent.find((m) => m.method === "eth_subscribe");
  reply(sock, ask.id, null);
  assert.strictEqual(sock.terminated, true);
  assert.match(w.health.subscription.lastError.message, /subscribe USDC answered without a subscription id/);
});
