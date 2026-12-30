const WebSocket = require("ws");

// One way to hold a websocket open for the payment listeners (LNbits, Arkade, the EVM
// subscriptions), so they all get the same timeouts, heartbeat, retries, /health fields and
// log lines instead of each doing its own variation:
// - the opening handshake times out, so a server that accepts and then stalls can't hang a
//   listener forever;
// - a heartbeat drops a connection nothing has come back on for a while (on 2026-10-28 the
//   LNbits socket died silently and Lightning payments went undispensed for 6.5 hours);
// - a connection that opens but isn't ready in time is dropped too (on 2026-11-17 an EVM
//   socket got one of its two subscriptions confirmed and sat half set up for hours, its
//   heartbeat answered the whole time);
// - a closed connection reconnects with backoff, moving on to the next URL after one that
//   didn't last, and back to the first URL (the first choice) after one that did, so a
//   socket that failed over doesn't stay on a backup for good (after the 2026-11-28 outage
//   the Polygon socket sat on its backup, dRPC, whose free tier the Hyperliquid socket needs);
// - every disconnect's cause (an error, a drop, or the server's close code) is logged and
//   kept in /health lastError, so an alert names why the connection is down now;
// - a bad URL or a handler that throws is logged as a failure instead of crashing the app;
// - logs and /health name the host only, never the path or query (API keys, the LNbits
//   websocket id).
const DEFAULTS = {
  handshakeTimeoutMs: 15 * 1000,
  heartbeatMs: 30 * 1000,
  silenceLimitMs: 75 * 1000,
  // An open connection that hasn't called ready() by then is dropped and retried.
  readyTimeoutMs: 30 * 1000,
  reconnectMinMs: 5 * 1000,
  reconnectMaxMs: 5 * 60 * 1000,
  // A connection that lasted this long retries the first URL with the backoff reset.
  stableMs: 60 * 1000,
  // While a server keeps failing, log the first failure and then at most this often.
  failureLogEveryMs: 15 * 60 * 1000,
};

const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return "?";
  }
};

// Socket errors can quote the URL; keep the message without it.
const describe = (e) =>
  String((e && e.message) || e)
    .replace(/(wss?|https?):\/\/[^\s"',)]+/g, "<url>")
    .slice(0, 200);

// options: label (log prefix), urls, and the protocol's hooks:
//   onOpen(conn)           set the connection up; call conn.ready() once it can carry
//                          payments (default: ready as soon as it opens)
//   onMessage(conn, data)  every message
//   heartbeat(conn)        every heartbeatMs while open (default: a websocket ping); may
//                          conn.drop() it
//   notReadyDetail()       what is still missing, for the log when ready() didn't come in
//                          time (optional)
// plus any DEFAULTS to override, and createSocket for tests.
const createResilientSocket = (options) => {
  const o = {
    createSocket: (url, socketOptions) => new WebSocket(url, socketOptions),
    onOpen: (conn) => conn.ready(),
    onMessage: () => {},
    heartbeat: (conn) => conn.ping(),
    ...DEFAULTS,
    ...options,
  };
  const { label, urls } = o;
  const health = {
    host: hostOf(urls[0]),
    firstChoiceHost: hostOf(urls[0]),
    connected: false,
    connectedSince: null,
    disconnectedSince: null,
    reconnects: 0,
    lastHeardAt: null,
    lastError: null,
  };
  let started = false;
  let stopped = false;
  let reconnectTimer = null;
  let urlIndex = 0;
  let delayMs = o.reconnectMinMs;
  let socket = null;
  let isOpen = false;
  let openedAt = null;
  let heartbeat = null;
  let readyTimer = null;
  let closeReason = null;
  let failuresInRow = 0;
  let lastFailureLogAt = 0;
  // Connection attempts since the last time it was ready, for the "connected" log line.
  let attempts = 0;

  const heard = () => {
    health.lastHeardAt = Date.now();
  };

  // Protocol hooks run inside socket events, where a throw would crash the whole app.
  const guarded = (what, fn) => {
    try {
      fn();
    } catch (e) {
      console.error(`[${label}] ${what} failed:`, e);
    }
  };

  const conn = {
    health,
    start() {
      if (started) return;
      started = true;
      health.disconnectedSince = Date.now();
      connect();
    },
    // The connection can carry payments now (LNbits: open; EVM: every token subscribed).
    ready() {
      clearTimeout(readyTimer);
      if (health.connected) return;
      const notes = [];
      if (health.reconnects > 0) notes.push(`was down ${Math.round((Date.now() - health.disconnectedSince) / 1000)}s`);
      if (attempts > 1) notes.push(`${attempts} attempts`);
      Object.assign(health, { connected: true, connectedSince: Date.now(), disconnectedSince: null });
      failuresInRow = 0;
      attempts = 0;
      console.log(`[${label}] connected via ${health.host}${notes.length ? ` (${notes.join(", ")})` : ""}`);
    },
    send(data) {
      if (isOpen) socket.send(data);
    },
    ping() {
      if (isOpen) socket.ping();
    },
    // Closes for good (shutdown, tests): no reconnect.
    stop() {
      stopped = true;
      clearTimeout(reconnectTimer);
      clearTimeout(readyTimer);
      clearInterval(heartbeat);
      if (socket) socket.terminate();
    },
    drop(reason) {
      if (!socket) return;
      closeReason = reason;
      health.lastError = { at: Date.now(), message: reason };
      console.error(`[${label}] dropping the connection to ${health.host}: ${reason}`);
      socket.terminate();
    },
  };

  const beat = () => {
    const silentMs = Date.now() - health.lastHeardAt;
    if (silentMs > o.silenceLimitMs) {
      conn.drop(`no reply for ${Math.round(silentMs / 1000)}s`);
      return;
    }
    guarded("heartbeat", () => o.heartbeat(conn));
  };

  const scheduleReconnect = () => {
    if (stopped) return;
    const closedHost = health.host;
    if (openedAt !== null && Date.now() - openedAt >= o.stableMs) {
      delayMs = o.reconnectMinMs;
      urlIndex = 0;
    } else {
      urlIndex = (urlIndex + 1) % urls.length;
    }
    Object.assign(health, {
      connected: false,
      connectedSince: null,
      disconnectedSince: health.disconnectedSince || Date.now(),
      reconnects: health.reconnects + 1,
    });
    failuresInRow++;
    if (failuresInRow === 1 || Date.now() - lastFailureLogAt >= o.failureLogEveryMs) {
      lastFailureLogAt = Date.now();
      const inRow = failuresInRow > 1 ? `, ${failuresInRow} failed attempts in a row` : "";
      console.log(
        `[${label}] connection to ${closedHost} closed (${closeReason}${inRow}), ` +
          `retrying via ${hostOf(urls[urlIndex])} in ${delayMs / 1000}s`,
      );
    }
    reconnectTimer = setTimeout(connect, delayMs);
    delayMs = Math.min(delayMs * 2, o.reconnectMaxMs);
  };

  const connect = () => {
    const url = urls[urlIndex];
    health.host = hostOf(url);
    openedAt = null;
    closeReason = null;
    attempts++;
    let s;
    try {
      s = o.createSocket(url, { handshakeTimeout: o.handshakeTimeoutMs });
    } catch (e) {
      // A malformed URL throws here instead of failing the way a dead server does.
      closeReason = describe(e);
      health.lastError = { at: Date.now(), message: closeReason };
      scheduleReconnect();
      return;
    }
    socket = s;
    // Events from a socket that has already been replaced don't count.
    const current = () => socket === s;

    s.on("open", () => {
      if (!current()) return;
      isOpen = true;
      openedAt = Date.now();
      heard();
      heartbeat = setInterval(beat, o.heartbeatMs);
      // Set before onOpen, which may call ready() (and clear it) straight away.
      readyTimer = setTimeout(() => {
        if (!current() || health.connected) return;
        let detail = "";
        if (o.notReadyDetail) guarded("notReadyDetail", () => (detail = `: ${o.notReadyDetail()}`));
        conn.drop(`not ready ${Math.round(o.readyTimeoutMs / 1000)}s after opening${detail}`);
      }, o.readyTimeoutMs);
      guarded("connection setup", () => o.onOpen(conn));
    });
    s.on("message", (data) => {
      if (!current()) return;
      heard();
      guarded("message handler", () => o.onMessage(conn, data));
    });
    s.on("ping", () => current() && heard());
    s.on("pong", () => current() && heard());
    s.on("error", (e) => {
      if (!current()) return;
      closeReason = closeReason || describe(e);
      health.lastError = { at: Date.now(), message: describe(e) };
    });
    s.on("close", (code, reason) => {
      if (!current()) return;
      socket = null;
      isOpen = false;
      clearInterval(heartbeat);
      clearTimeout(readyTimer);
      if (!closeReason) {
        const said = reason && reason.length ? `: ${describe(reason.toString())}` : "";
        closeReason = code ? `by the server, code ${code}${said}` : "by the server";
      }
      health.lastError = { at: Date.now(), message: closeReason };
      scheduleReconnect();
    });
  };

  return conn;
};

module.exports = {
  createResilientSocket,
  hostOf,
  DEFAULTS,
};
