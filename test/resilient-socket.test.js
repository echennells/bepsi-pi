// node --test test/resilient-socket.test.js — the shared websocket connection: timeouts,
// heartbeat, retries, logging. Some tests use a real ws server on localhost.
const test = require("node:test");
const assert = require("node:assert");
const net = require("node:net");
const { EventEmitter } = require("node:events");
const { WebSocketServer } = require("ws");
const { createResilientSocket } = require("../src/resilient-socket");

class FakeSocket extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.terminated = false;
    FakeSocket.all.push(this);
  }

  send() {}

  ping() {}

  terminate() {
    this.terminated = true;
  }
}
FakeSocket.all = [];

// Collects what the module logs, so tests can check it (and keep the output quiet).
const captureLogs = (t) => {
  const lines = [];
  const { log, error } = console;
  console.log = (...a) => lines.push(a.join(" "));
  console.error = (...a) => lines.push(a.map((x) => (x instanceof Error ? x.message : x)).join(" "));
  t.after(() => {
    console.log = log;
    console.error = error;
  });
  return lines;
};

const waitFor = async (predicate, what, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
};

test("a server that accepts but never answers the handshake times out and is retried", async (t) => {
  const logs = captureLogs(t);
  const accepted = [];
  const server = net.createServer((sock) => accepted.push(sock)); // accepts TCP, never answers the upgrade
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const conn = createResilientSocket({
    label: "Test",
    urls: [`ws://127.0.0.1:${port}/secret-websocket-id?key=abc123`],
    handshakeTimeoutMs: 200,
    reconnectMinMs: 50,
  });
  t.after(() => {
    conn.stop();
    accepted.forEach((sock) => sock.destroy());
    server.close();
  });
  conn.start();
  await waitFor(() => conn.health.reconnects >= 2, "two timed-out attempts");
  assert.match(conn.health.lastError.message, /handshake has timed out/i);
  assert.strictEqual(conn.health.connected, false);
  const all = logs.join("\n");
  assert.match(all, new RegExp(`connection to 127\\.0\\.0\\.1:${port} closed \\(Opening handshake has timed out\\)`));
  assert.doesNotMatch(all + JSON.stringify(conn.health), /secret-websocket-id|abc123/, "host only, never the path or query");
});

test("a real connection that goes silent is dropped, and the next one is ready again", async (t) => {
  const logs = captureLogs(t);
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((r) => server.on("listening", r));
  let connections = 0;
  server.on("connection", (socket) => {
    connections++;
    // The first connection stops reading, like a path that died: no pongs come back.
    if (connections === 1) socket._socket.pause();
  });
  const conn = createResilientSocket({
    label: "Test",
    urls: [`ws://127.0.0.1:${server.address().port}`],
    heartbeatMs: 50,
    silenceLimitMs: 200,
    reconnectMinMs: 50,
  });
  t.after(() => {
    conn.stop();
    server.clients.forEach((c) => c.terminate());
    server.close();
  });
  conn.start();
  await waitFor(() => conn.health.connected, "first connection");
  await waitFor(() => conn.health.reconnects === 1, "the silent connection to be dropped");
  assert.match(conn.health.lastError.message, /no reply for 0s/);
  await waitFor(() => conn.health.connected, "second connection");
  assert.strictEqual(connections, 2);
  // A live connection keeps answering the heartbeat.
  await new Promise((r) => setTimeout(r, 500));
  assert.strictEqual(conn.health.connected, true);
  assert.strictEqual(conn.health.reconnects, 1);
  assert.ok(logs.some((l) => /\[Test\] connected via 127\.0\.0\.1:\d+ \(was down 0s\)/.test(l)));
});

test("a malformed URL counts as a failed attempt instead of crashing the app", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  captureLogs(t);
  const conn = createResilientSocket({ label: "Test", urls: ["not a url"] });
  t.after(() => conn.stop());
  assert.doesNotThrow(() => conn.start());
  assert.strictEqual(conn.health.reconnects, 1);
  assert.match(conn.health.lastError.message, /invalid url/i);
  t.mock.timers.tick(5 * 1000);
  assert.strictEqual(conn.health.reconnects, 2, "keeps retrying on the backoff");
});

test("a handler that throws is logged and the connection stays up", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  const logs = captureLogs(t);
  FakeSocket.all = [];
  const conn = createResilientSocket({
    label: "Test",
    urls: ["wss://a.example/x"],
    createSocket: (url) => new FakeSocket(url),
    onMessage: () => {
      throw new Error("bad payload");
    },
  });
  t.after(() => conn.stop());
  conn.start();
  const sock = FakeSocket.all[0];
  sock.emit("open");
  assert.doesNotThrow(() => sock.emit("message", Buffer.from("garbage")));
  assert.ok(logs.some((l) => l.includes("[Test] message handler failed: bad payload")));
  assert.strictEqual(sock.terminated, false);
  assert.strictEqual(conn.health.connected, true);
});

test("a server that keeps failing is logged once, then at most every 15 minutes", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  const logs = captureLogs(t);
  FakeSocket.all = [];
  const conn = createResilientSocket({
    label: "Test",
    urls: ["wss://a.example/x"],
    createSocket: (url) => new FakeSocket(url),
  });
  t.after(() => conn.stop());
  conn.start();
  const delays = [];
  for (let minute = 0; minute < 60; ) {
    const sock = FakeSocket.all[FakeSocket.all.length - 1];
    sock.emit("error", new Error("connect ETIMEDOUT 10.0.0.1:443"));
    sock.emit("close");
    const before = FakeSocket.all.length;
    let waited = 0;
    while (FakeSocket.all.length === before) {
      t.mock.timers.tick(1000);
      waited += 1000;
    }
    delays.push(waited / 1000);
    minute += waited / 60000;
  }
  assert.deepStrictEqual(delays.slice(0, 8), [5, 10, 20, 40, 80, 160, 300, 300], "backoff doubles up to 5 min");
  const closed = logs.filter((l) => l.includes("connection to a.example closed"));
  assert.ok(closed.length >= 4 && closed.length <= 5, `${closed.length} log lines in an hour of failures`);
  assert.match(closed[closed.length - 1], /connect ETIMEDOUT 10\.0\.0\.1:443, \d+ failed attempts in a row/);
});

test("stop() closes the connection for good", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  captureLogs(t);
  FakeSocket.all = [];
  const conn = createResilientSocket({ label: "Test", urls: ["wss://a.example/x"], createSocket: (url) => new FakeSocket(url) });
  conn.start();
  const sock = FakeSocket.all[0];
  sock.emit("open");
  conn.stop();
  assert.strictEqual(sock.terminated, true);
  sock.emit("close");
  t.mock.timers.tick(10 * 60 * 1000);
  assert.strictEqual(FakeSocket.all.length, 1, "no reconnect");
});

test("a connection that opens but never gets ready is dropped and retried", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  const logs = captureLogs(t);
  FakeSocket.all = [];
  const conn = createResilientSocket({
    label: "Test",
    urls: ["wss://a.example/x"],
    createSocket: (url) => new FakeSocket(url),
    onOpen: () => {}, // the protocol never confirms
    notReadyDetail: () => "waiting on B",
  });
  t.after(() => conn.stop());
  conn.start();
  const first = FakeSocket.all[0];
  first.emit("open");
  t.mock.timers.tick(30 * 1000 - 1);
  assert.strictEqual(first.terminated, false);
  t.mock.timers.tick(1);
  assert.strictEqual(first.terminated, true, "the heartbeat alone would have kept it");
  assert.strictEqual(conn.health.lastError.message, "not ready 30s after opening: waiting on B");
  first.emit("close", 1006, Buffer.alloc(0));
  const all = logs.join("\n");
  assert.match(all, /\[Test\] dropping the connection to a\.example: not ready 30s after opening: waiting on B/);
  assert.match(all, /connection to a\.example closed \(not ready 30s after opening: waiting on B\), retrying via a\.example in 5s/);
  t.mock.timers.tick(5 * 1000);
  const second = FakeSocket.all[1];
  second.emit("open");
  t.mock.timers.tick(2 * 1000);
  conn.ready();
  assert.strictEqual(conn.health.connected, true);
  assert.ok(logs.some((l) => l === "[Test] connected via a.example (was down 37s, 2 attempts)"), logs.join("\n"));
  t.mock.timers.tick(60 * 1000);
  assert.strictEqual(second.terminated, false, "ready in time, so the timer doesn't fire");
});

test("a close by the server names its close code and keeps it as the reason", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
  const logs = captureLogs(t);
  FakeSocket.all = [];
  const conn = createResilientSocket({ label: "Test", urls: ["wss://a.example/x"], createSocket: (url) => new FakeSocket(url) });
  t.after(() => conn.stop());
  conn.start();
  FakeSocket.all[0].emit("open");
  t.mock.timers.tick(61 * 1000);
  FakeSocket.all[0].emit("close", 1001, Buffer.from("going away, see wss://a.example/secret"));
  assert.strictEqual(conn.health.lastError.message, "by the server, code 1001: going away, see <url>");
  assert.ok(logs.some((l) => l.includes("connection to a.example closed (by the server, code 1001: going away, see <url>)")));
  t.mock.timers.tick(5 * 1000);
  FakeSocket.all[1].emit("open");
  FakeSocket.all[1].emit("close"); // no code at all
  assert.strictEqual(conn.health.lastError.message, "by the server");
});
