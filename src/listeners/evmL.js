const { ethers } = require("ethers");
const WebSocket = require("ws");
const { dispenseFromPayments, logPayment } = require("../machine");
const { VENDOR_SELECTION_TO_PIN_MAPPING, NETWORKS } = require("../constants");
const { randomPin } = require("../common");
const { PAYMENT_ADDRESS } = require("../env");
const { createResilientSocket } = require("../resilient-socket");

// ethers' contract.on() polls in the background and drops RPC errors on the floor: when
// polygon-rpc.com and Ankr's Optimism endpoint started demanding API keys, those two
// listeners went silent with nothing in the logs. Each network now runs its own
// eth_getLogs poll, so every failure is logged, counted and reported in /health, and the
// next RPC in the network's list takes over.
const POLL_INTERVAL_MS = 15 * 1000;
const MAX_BACKOFF_MS = 2 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20 * 1000;
// Move to the next RPC in the list after this many failed polls in a row.
const FAILURES_BEFORE_SWITCH = 2;
// While on a backup RPC, try the first choice (the network's `rpc`) again this often. After
// the 2026-11-28 internet outage Polygon, Base and Arbitrum stayed on their last backup,
// dRPC, for good, and dRPC's free tier is what the Hyperliquid subscription relies on.
const FIRST_CHOICE_RETRY_MS = 10 * 60 * 1000;
// Blocks per eth_getLogs call. Public RPCs cap the range (Citrea at 1000), so it shrinks
// when one refuses and only grows back up to half the size that failed.
const MAX_LOG_RANGE = 2000;
const MIN_LOG_RANGE = 10;
// Load-balanced RPCs (publicnode) can answer eth_blockNumber from a server a block ahead of
// the one that then gets the eth_getLogs ("invalid block range params"). Staying a couple of
// blocks behind avoids that race and the shallowest reorgs, at a cost of a few seconds.
const HEAD_LAG_BLOCKS = 2;
// Catching up after an outage spreads over several polls instead of one burst.
const MAX_CALLS_PER_POLL = 50;
// A payment first seen this long after it was made (after an RPC outage) is not dispensed,
// because nobody is standing at the machine any more. It is reported in /health instead,
// where the watchdog alerts, so someone can refund it or dispense by hand.
const LATE_PAYMENT_MS =
  (parseFloat(process.env.EVM_LATE_PAYMENT_MINUTES) || 10) * 60 * 1000;
const LATE_PAYMENTS_KEPT = 20;
// Catch-up after an outage goes back at most this far: anything older could not be dispensed
// anyway. Blocks beyond it are skipped and reported in /health (skippedRanges), so someone can
// check an explorer for payments in that window.
const MAX_CATCHUP_MS = LATE_PAYMENT_MS;
// Hyperliquid's public RPC serves only the last ~2-3 minutes freely and rations older
// ("archived") blocks at 3000 per day. When it refuses, jump to this many blocks behind the
// head instead of retrying the same old blocks forever.
const RECENT_BLOCKS_AFTER_REFUSAL = 50;
const SKIPPED_RANGES_KEPT = 20;
// Logs already handled, so a rescan never dispenses twice.
const PROCESSED_KEPT = 1000;
// A poll failing every 15 s would flood the log: after the first failure, repeat at most this often.
const ERROR_LOG_EVERY_MS = 15 * 60 * 1000;

// Where a network has a free websocket RPC, payments are also pushed to us (eth_subscribe
// "logs") about half a second after their block, instead of the poll's 4-19 s. The poll
// stays on as the safety net: a subscription can die without a word, like the LNbits
// socket did on 2026-10-28. The connection is the shared resilient socket (timeouts,
// heartbeat, retries); its heartbeat here is eth_blockNumber, which also catches a backend
// that stopped following the chain.
const SUB_STUCK_HEAD_MS = 2 * 60 * 1000;
// The poll finding a payment from a block made this long after we subscribed means the
// subscription missed it.
const SUB_MISSED_GRACE_MS = 10 * 1000;

const TRANSFER_TOPIC = ethers.utils.id("Transfer(address,address,uint256)");

const hex = (n) => "0x" + n.toString(16);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Only the host is logged or reported, never a key in the path or query.
const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return "?";
  }
};

// EVM_RPC_<NETWORK> (e.g. EVM_RPC_POLYGON) replaces a network's RPC list, comma-separated,
// for example with a keyed URL.
const rpcUrlsFor = (network) => {
  const override = process.env[`EVM_RPC_${network.name.toUpperCase()}`];
  if (override) {
    return override.split(",").map((u) => u.trim()).filter(Boolean);
  }
  return [network.rpc, ...(network.rpcFallbacks || [])];
};

// EVM_WSS_<NETWORK> replaces a network's websocket list the same way; "none" turns the
// subscription off.
const wssUrlsFor = (network) => {
  const override = process.env[`EVM_WSS_${network.name.toUpperCase()}`];
  if (override) {
    return override.trim() === "none" ? [] : override.split(",").map((u) => u.trim()).filter(Boolean);
  }
  return network.wss || [];
};

// A rate limit is not a block-range cap: retrying in smaller ranges only adds requests to an
// RPC that is already refusing us (on 2026-12-10 rpc.hyperliquid.xyz took ~6 s to refuse each
// of the five shrinking eth_getLogs every poll). Fail the poll instead, so the backup takes over.
const isRateLimited = (message) => /rate.?limit|too many requests|HTTP 429/i.test(message);

// ethers errors embed the request URL (and with it any key); keep the code, the HTTP
// status and the RPC's own message.
const describeError = (e) => {
  let rpcMessage;
  try {
    rpcMessage = JSON.parse(e.body).error.message;
  } catch {}
  const parts = [e.code || e.name || "Error"];
  if (e.status) parts.push(`HTTP ${e.status}`);
  parts.push(rpcMessage || (e.error && e.error.message) || e.reason || e.message || String(e));
  return parts
    .join(" ")
    .replace(/https?:\/\/[^\s"',)]+/g, "<url>")
    .slice(0, 200);
};

let createProvider = (url) =>
  new ethers.providers.StaticJsonRpcProvider({ url, timeout: REQUEST_TIMEOUT_MS });
// Tests swap this out; the options carry the shared socket's handshake timeout.
let createSocket = (url, options) => new WebSocket(url, options);

const watchers = [];

const handleStablecoinPayments = async (from, amount, network, stablecoin) => {
  const formattedAmount = ethers.utils.formatUnits(amount, stablecoin.decimals);
  const minAmount = ethers.utils.parseUnits("1", stablecoin.decimals);

  if (ethers.BigNumber.from(amount).lt(minAmount)) {
    console.log(
      `[EVM] Insufficient amount: ${formattedAmount} ${stablecoin.symbol} from ${from} on ${network.name}`,
    );
    return;
  }

  const selection = parseInt(amount.toString().slice(-1), 10);
  let pin = VENDOR_SELECTION_TO_PIN_MAPPING[selection];

  if (Number.isNaN(pin) || pin === undefined) {
    pin = randomPin();
  }

  console.log(
    `[EVM] Payment received: ${formattedAmount} ${stablecoin.symbol} on ${network.name}, dispensing pin ${pin}`,
  );

  try {
    const numericAmount = parseFloat(formattedAmount);
    logPayment(pin, stablecoin.symbol, numericAmount, "evm");
    await dispenseFromPayments(pin, stablecoin.symbol);
  } catch (error) {
    console.error(`[EVM] Dispense failed for pin ${pin}:`, error.message);
  }
};

const createWatcher = (network, paymentAddress) => {
  const urls = rpcUrlsFor(network);
  const wssUrls = wssUrlsFor(network);
  const tokensByAddress = {};
  for (const stablecoin of network.stablecoins) {
    tokensByAddress[stablecoin.address.toLowerCase()] = stablecoin;
  }
  const w = {
    network,
    label: network.name,
    paymentAddress,
    recipientTopic: ethers.utils.hexZeroPad(paymentAddress, 32).toLowerCase(),
    tokensByAddress,
    tokenAddresses: Object.keys(tokensByAddress),
    urls,
    urlIndex: 0,
    provider: createProvider(urls[0]),
    // Set once the current RPC refuses a log query without a token address (publicnode).
    perToken: false,
    cursor: null,
    // Estimated wall-clock time of the cursor block: when the cursor was last caught up,
    // moved forward proportionally while catching up.
    cursorAt: null,
    range: MAX_LOG_RANGE,
    rangeCap: MAX_LOG_RANGE,
    // Payment key -> { source, logIndex } of the copy that was handled.
    processed: new Map(),
    // Logs being handled right now, so the subscription and the poll can't both take one.
    inFlight: new Set(),
    wssUrls,
    lastErrorLogAt: 0,
    lastFirstChoiceTryAt: 0,
    health: {
      ok: false,
      rpcHost: hostOf(urls[0]),
      // When the poll left the first-choice RPC; null while on it.
      onBackupSince: null,
      lastPollAt: null,
      lastPollError: null,
      consecutiveFailures: 0,
      rpcSwitches: 0,
      headBlock: null,
      cursorBlock: null,
      lagBlocks: null,
      lastPaymentAt: null,
      latePayments: [],
      skippedRanges: [],
      // The subscription socket's health, filled in by createSubscription.
      subscription: null,
      paymentsFirstSeenBy: { subscription: 0, poll: 0 },
    },
  };
  if (wssUrls.length) {
    w.socket = createSubscription(w);
    w.health.subscription = w.socket.health;
  }
  return w;
};

const useRpc = (w, index) => {
  if (index !== 0 && w.urlIndex === 0) {
    w.health.onBackupSince = Date.now();
    w.lastFirstChoiceTryAt = Date.now();
  } else if (index === 0) {
    w.health.onBackupSince = null;
  }
  w.urlIndex = index;
  w.provider = createProvider(w.urls[index]);
  w.range = MAX_LOG_RANGE;
  w.rangeCap = MAX_LOG_RANGE;
  w.perToken = false;
  w.health.rpcHost = hostOf(w.urls[index]);
};

const switchRpc = (w) => {
  useRpc(w, (w.urlIndex + 1) % w.urls.length);
  w.health.rpcSwitches++;
  console.error(`[EVM] ${w.label}: switching to ${w.health.rpcHost}`);
};

// On a working backup, every FIRST_CHOICE_RETRY_MS: run one poll on the first-choice RPC.
// If it works, stay there; if not, go straight back to the backup, which then polls as
// usual, so a first choice that is still down costs one failed request, not a failed poll.
async function tryFirstChoice(w) {
  if (w.urlIndex === 0 || w.health.consecutiveFailures > 0) return false;
  if (Date.now() - w.lastFirstChoiceTryAt < FIRST_CHOICE_RETRY_MS) return false;
  w.lastFirstChoiceTryAt = Date.now();
  const backup = w.urlIndex;
  const backupHost = w.health.rpcHost;
  const leftAt = w.health.onBackupSince;
  const awayMin = Math.round((Date.now() - leftAt) / 60000);
  useRpc(w, 0);
  try {
    await pollOnce(w);
    console.log(`[EVM] ${w.label}: back on ${w.health.rpcHost} (first choice) after ${awayMin} min on ${backupHost}`);
    return true;
  } catch (e) {
    const firstHost = w.health.rpcHost;
    useRpc(w, backup);
    w.health.onBackupSince = leftAt;
    w.lastFirstChoiceTryAt = Date.now();
    console.log(`[EVM] ${w.label}: first choice ${firstHost} still failing (${describeError(e)}), staying on ${backupHost}`);
    return false;
  }
}

const remember = (map, key, value) => {
  map.set(key, value);
  if (map.size > PROCESSED_KEPT) {
    map.delete(map.keys().next().value);
  }
};

// One key per payment, whichever RPC reports it: the transfer itself (tx, token, sender,
// amount), normalised, not the RPC's logIndex. The subscription and the poll use different
// RPCs, and on 2026-10-31 their copies of one Hyperliquid payment got different keys, so it
// dispensed twice. Two identical transfers in one transaction would count once.
const quantity = (h) => String(h).toLowerCase().replace(/^0x0*(?=.)/, "0x");
const paymentKey = (log) =>
  [log.transactionHash, log.address, log.topics?.[1], log.data].map(quantity).join(":");

// Moves the cursor forward without checking the blocks in between, and says so.
const skipTo = (w, newCursor, reason) => {
  const now = Date.now();
  const skipped = {
    at: now,
    network: w.label,
    fromBlock: w.cursor + 1,
    toBlock: newCursor,
    blocks: newCursor - w.cursor,
    fromTime: w.cursorAt,
    toTime: null,
    reason,
  };
  // The blocks kept for catch-up span the rest of the time up to now.
  w.cursorAt = Math.max(w.cursorAt || now, now - MAX_CATCHUP_MS);
  skipped.toTime = w.cursorAt;
  w.cursor = newCursor;
  w.health.skippedRanges = [...w.health.skippedRanges, skipped].slice(-SKIPPED_RANGES_KEPT);
  console.error(
    `[EVM] ${w.label}: NOT checked for payments: blocks ${skipped.fromBlock}-${skipped.toBlock} ` +
      `(${skipped.blocks} blocks, ~${Math.round((skipped.toTime - (skipped.fromTime || skipped.toTime)) / 60000)} min): ` +
      `${reason}. Check an explorer for payments to ${w.paymentAddress} in that window.`,
  );
};

// source is "subscription" (pushed as its block was made) or "poll".
async function handleLog(w, log, source = "poll") {
  if (log.removed) return;
  const key = paymentKey(log);
  const seen = w.processed.get(key);
  if (seen && seen.logIndex !== log.logIndex) {
    console.log(
      `[EVM] ${w.label}: ${source} copy of tx ${log.transactionHash} skipped, already handled ` +
        `from the ${seen.source} (logIndex ${log.logIndex} here, ${seen.logIndex} there)`,
    );
  }
  if (seen || w.inFlight.has(key)) return;
  const stablecoin = w.tokensByAddress[String(log.address).toLowerCase()];
  if (!stablecoin) return;
  w.inFlight.add(key);
  try {
    await handleNewLog(w, log, source, key, stablecoin);
  } finally {
    w.inFlight.delete(key);
  }
}

async function handleNewLog(w, log, source, key, stablecoin) {
  // A pushed payment is from the block just made. A polled one is normally seen within one
  // poll of being made, but after an outage it may be old. A failure here throws before the
  // log counts as handled, so it is retried.
  let paidAt = Date.now();
  if (source === "poll") {
    const block = await w.provider.send("eth_getBlockByNumber", [log.blockNumber, false]);
    paidAt = parseInt(block.timestamp, 16) * 1000;
  }
  remember(w.processed, key, { source, logIndex: log.logIndex });
  w.health.paymentsFirstSeenBy[source]++;
  console.log(`[EVM] ${w.label}: tx ${log.transactionHash} (logIndex ${log.logIndex}) first seen by the ${source}`);
  const sub = w.health.subscription;
  if (source === "poll" && sub && sub.connected && paidAt > sub.connectedSince + SUB_MISSED_GRACE_MS) {
    w.socket.drop(`missed a payment the poll found (tx ${log.transactionHash})`);
  }
  const from = ethers.utils.hexDataSlice(log.topics[1], 12);
  const amount = ethers.BigNumber.from(log.data);
  if (Date.now() - paidAt > LATE_PAYMENT_MS) {
    const late = {
      at: Date.now(),
      paidAt,
      network: w.label,
      symbol: stablecoin.symbol,
      amount: ethers.utils.formatUnits(amount, stablecoin.decimals),
      txHash: log.transactionHash,
    };
    w.health.latePayments = [...w.health.latePayments, late].slice(-LATE_PAYMENTS_KEPT);
    console.error(
      `[EVM] LATE payment, NOT dispensed: ${late.amount} ${late.symbol} on ${w.label} made ${Math.round(
        (late.at - paidAt) / 60000,
      )} min ago (tx ${late.txHash}); refund it or dispense by hand`,
    );
    return;
  }
  w.health.lastPaymentAt = Date.now();
  await handleStablecoinPayments(from, amount, w.network, stablecoin);
}

// Transfers to us in [from, to]. One query for any token where the RPC allows it, which is
// what matters for Hyperliquid's archive quota; publicnode insists on an address, so there
// it is one query per token. (Hyperliquid also rejects a list of token addresses.)
async function queryLogs(w, from, to, count) {
  const filter = { fromBlock: hex(from), toBlock: hex(to), topics: [TRANSFER_TOPIC, null, w.recipientTopic] };
  if (!w.perToken) {
    count();
    return w.provider.send("eth_getLogs", [filter]);
  }
  const logs = [];
  for (const address of w.tokenAddresses) {
    count();
    logs.push(...(await w.provider.send("eth_getLogs", [{ ...filter, address }])));
  }
  return logs;
}

// Handles every transfer to the payment address since the last poll, oldest first. The
// cursor only moves past ranges whose logs were all handled.
async function pollOnce(w) {
  const head = parseInt(await w.provider.send("eth_blockNumber", []), 16);
  w.health.headBlock = head;
  const safeHead = head - HEAD_LAG_BLOCKS;
  if (w.cursor === null) {
    // Only payments made after startup dispense.
    w.cursor = safeHead;
    w.cursorAt = Date.now();
  }
  // More than MAX_CATCHUP_MS behind (an outage): keep only the newest MAX_CATCHUP_MS of
  // blocks, estimating blocks per ms from how far the chain moved while we were away.
  const behindMs = Date.now() - w.cursorAt;
  if (w.cursor < safeHead && behindMs > MAX_CATCHUP_MS) {
    const keep = Math.floor(((safeHead - w.cursor) * MAX_CATCHUP_MS) / behindMs);
    skipTo(w, safeHead - keep, `more than ${MAX_CATCHUP_MS / 60000} min behind`);
  }
  const startCursor = w.cursor;
  const startCursorAt = w.cursorAt;
  let calls = 0;
  while (w.cursor < safeHead && calls < MAX_CALLS_PER_POLL) {
    const from = w.cursor + 1;
    const to = Math.min(safeHead, w.cursor + w.range);
    let logs;
    try {
      logs = await queryLogs(w, from, to, () => calls++);
    } catch (e) {
      if (!w.perToken && /specify an address/i.test(describeError(e))) {
        w.perToken = true;
        continue;
      }
      if (/archived/i.test(describeError(e))) {
        const recent = safeHead - RECENT_BLOCKS_AFTER_REFUSAL;
        if (recent > w.cursor) {
          skipTo(w, recent, `RPC refused older blocks (${describeError(e)})`);
          continue;
        }
        throw e;
      }
      if (isRateLimited(describeError(e))) throw e;
      // Most often the RPC's block-range cap: retry the same blocks in smaller steps.
      if (w.range > MIN_LOG_RANGE) {
        w.rangeCap = Math.max(MIN_LOG_RANGE, Math.floor(w.range / 2));
        w.range = Math.max(MIN_LOG_RANGE, Math.floor(w.range / 4));
        continue;
      }
      throw e;
    }
    const ordered = [...logs].sort(
      (a, b) =>
        parseInt(a.blockNumber, 16) - parseInt(b.blockNumber, 16) ||
        parseInt(a.logIndex, 16) - parseInt(b.logIndex, 16),
    );
    for (const log of ordered) {
      await handleLog(w, log);
    }
    w.cursor = to;
    w.range = Math.min(w.rangeCap, w.range * 2);
  }
  if (w.cursor >= safeHead) {
    w.cursorAt = Date.now();
  } else if (w.cursor > startCursor) {
    w.cursorAt =
      startCursorAt + ((w.cursor - startCursor) / (safeHead - startCursor)) * (Date.now() - startCursorAt);
  }
  w.health.cursorBlock = w.cursor;
  // Negative when a lagging RPC took over; the cursor waits for it to catch up.
  w.health.lagBlocks = Math.max(0, safeHead - w.cursor);
}

// One poll plus its bookkeeping; returns how long to wait before the next one.
async function tick(w, delayMs = POLL_INTERVAL_MS) {
  const { health } = w;
  try {
    if (!(await tryFirstChoice(w))) await pollOnce(w);
    if (health.consecutiveFailures > 0) {
      console.log(
        `[EVM] ${w.label}: polling again via ${health.rpcHost} after ${health.consecutiveFailures} failed polls`,
      );
    }
    health.ok = true;
    health.lastPollAt = Date.now();
    health.lastPollError = null;
    health.consecutiveFailures = 0;
    return POLL_INTERVAL_MS;
  } catch (e) {
    const message = describeError(e);
    health.ok = false;
    health.consecutiveFailures++;
    health.lastPollError = { at: Date.now(), rpcHost: health.rpcHost, message };
    if (health.consecutiveFailures === 1 || Date.now() - w.lastErrorLogAt >= ERROR_LOG_EVERY_MS) {
      w.lastErrorLogAt = Date.now();
      console.error(
        `[EVM] ${w.label}: poll via ${health.rpcHost} failed (${health.consecutiveFailures} in a row): ${message}`,
      );
    }
    if (w.urls.length > 1 && health.consecutiveFailures % FAILURES_BEFORE_SWITCH === 0) {
      switchRpc(w);
    }
    return Math.min(delayMs * 2, MAX_BACKOFF_MS);
  }
}

async function runWatcher(w) {
  let delayMs = POLL_INTERVAL_MS;
  for (;;) {
    delayMs = await tick(w, delayMs);
    await sleep(delayMs);
  }
}

// One websocket per network with one eth_subscribe per token (Hyperliquid rejects a list of
// token addresses); ready once every token's subscription is confirmed. The shared socket
// drops a connection that isn't ready 30 s after opening, and the log names the tokens
// still unconfirmed (on 2026-11-17 publicnode confirmed only one of Arbitrum's two and the
// socket sat half subscribed for hours).
function createSubscription(w) {
  const symbolOf = (address) => w.tokensByAddress[address].symbol;
  // Request id -> { kind: "subscribe", address } or { kind: "head" }.
  let pending = {};
  // Ids the server gave our subscriptions (pushes carry them); tokens whose subscribe was
  // answered. Counted per token, so a server that hands out one id twice still gets ready.
  let subscriptionIds = new Set();
  let confirmed = new Set();
  let nextId = 1;
  let head = null;
  let headMovedAt = null;
  const send = (conn, method, params, request) => {
    pending[nextId] = request;
    conn.send(JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }));
  };
  const describeRequest = (request) =>
    request.kind === "subscribe" ? `subscribe ${symbolOf(request.address)}` : request.kind;
  return createResilientSocket({
    label: `EVM ${w.label}`,
    urls: w.wssUrls,
    createSocket: (url, options) => createSocket(url, options),
    onOpen: (conn) => {
      pending = {};
      subscriptionIds = new Set();
      confirmed = new Set();
      head = null;
      headMovedAt = null;
      for (const address of w.tokenAddresses) {
        send(conn, "eth_subscribe", ["logs", { address, topics: [TRANSFER_TOPIC, null, w.recipientTopic] }], {
          kind: "subscribe",
          address,
        });
      }
    },
    notReadyDetail: () => {
      const missing = w.tokenAddresses.filter((address) => !confirmed.has(address)).map(symbolOf);
      return `${confirmed.size} of ${w.tokenAddresses.length} subscriptions confirmed, no reply for ${missing.join(", ")}`;
    },
    heartbeat: (conn) => {
      if (headMovedAt && Date.now() - headMovedAt > SUB_STUCK_HEAD_MS) {
        conn.drop(`head stuck at block ${head} for ${Math.round((Date.now() - headMovedAt) / 1000)}s`);
      } else {
        send(conn, "eth_blockNumber", [], { kind: "head" });
      }
    },
    onMessage: (conn, data) => {
      const msg = JSON.parse(data.toString("utf-8"));
      if (msg.method === "eth_subscription") {
        const params = msg.params || {};
        if (subscriptionIds.has(params.subscription) && params.result) {
          handleLog(w, params.result, "subscription").catch((e) =>
            console.error(`[EVM] ${w.label}: pushed payment failed (the poll will retry it):`, describeError(e)),
          );
        }
        return;
      }
      const request = pending[msg.id];
      delete pending[msg.id];
      if (msg.error) {
        const said = String(msg.error.message).slice(0, 120);
        conn.drop(
          request
            ? `${describeRequest(request)} refused: ${said}`
            : `server error not tied to a request we sent (id ${JSON.stringify(msg.id ?? null)}): ${said}`,
        );
      } else if (!request) {
        // A reply to nothing we have open (e.g. from before a reconnect): nothing to do.
      } else if (request.kind === "subscribe") {
        if (!msg.result) {
          conn.drop(`${describeRequest(request)} answered without a subscription id`);
          return;
        }
        subscriptionIds.add(msg.result);
        confirmed.add(request.address);
        if (confirmed.size === w.tokenAddresses.length) conn.ready();
      } else if (request.kind === "head") {
        const n = parseInt(msg.result, 16);
        if (n !== head) {
          head = n;
          headMovedAt = Date.now();
        }
      }
    },
  });
}

function runSubscription(w) {
  w.socket.start();
}

const startEvmListener = () => {
  console.log("[EVM] Starting EVM payment listener");

  Object.values(NETWORKS)
    .filter(({ implementation }) => implementation === "EVM")
    .forEach((network) => {
      const paymentAddress = network.paymentAddress || PAYMENT_ADDRESS;
      if (!paymentAddress) {
        console.error(`[EVM] ${network.name}: no payment address configured, not watching`);
        return;
      }
      const w = createWatcher(network, paymentAddress);
      for (const { symbol } of network.stablecoins) {
        console.log(`[EVM] Watching ${symbol} on ${network.name} to ${paymentAddress}`);
      }
      watchers.push(w);
      runWatcher(w).catch((e) =>
        console.error(`[EVM] ${w.label}: watcher stopped:`, e),
      );
      if (w.socket) {
        runSubscription(w);
      }
    });
};

const getEvmHealth = () => ({
  pollIntervalSec: POLL_INTERVAL_MS / 1000,
  latePaymentMinutes: LATE_PAYMENT_MS / 60000,
  maxCatchupMinutes: MAX_CATCHUP_MS / 60000,
  watchers: watchers.map((w) => ({
    network: w.label,
    symbols: Object.values(w.tokensByAddress).map((s) => s.symbol),
    paymentAddress: w.paymentAddress,
    rpcHosts: w.urls.map(hostOf),
    queryMode: w.perToken ? "per-token" : "single",
    ...w.health,
  })),
});

module.exports = {
  startEvmListener,
  getEvmHealth,
  // For tests only.
  _test: {
    createWatcher,
    pollOnce,
    tick,
    describeError,
    runSubscription,
    HEAD_LAG_BLOCKS,
    SUB_STUCK_HEAD_MS,
    FIRST_CHOICE_RETRY_MS,
    setProviderFactory: (f) => {
      createProvider = f;
    },
    setSocketFactory: (f) => {
      createSocket = f;
    },
  },
};
