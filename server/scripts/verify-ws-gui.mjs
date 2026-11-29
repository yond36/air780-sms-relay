import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { convertV4MiniflareOptions, coupleWebSocket, Log, LogLevel, Miniflare, Response as LocalResponse, WebSocketPair as LocalWebSocketPair } from "miniflare";
import NodeWebSocket from "ws";
import { splitMigrationSql } from "../test/helpers/migration-sql.js";

// Local-only fixtures: no Wrangler config, production credentials, SIM API or
// external delivery. Every launch gets a new temporary storage root, deleted on
// shutdown. --smoke exercises the public approval flow and exits by itself.
const root = new URL("../", import.meta.url);
const origin = "http://127.0.0.1:8794";
const password = "local-ws-gui-test";
const smoke = process.argv.includes("--smoke");
const retryMs = 5000;
const syntheticNumber = "00000000000";
const fixtures = [
  { identity: "GUI-WS-READY", token: "A".repeat(43), code: "01020304", initial: "active", sending: true, name: "WS 模拟设备（可发送）" },
  { identity: "GUI-WS-READONLY", token: "B".repeat(43), code: "02030405", initial: "active", sending: false, name: "WS 模拟设备（仅上报）" },
  { identity: "GUI-CLAIM-APPROVE", token: "C".repeat(43), code: "00123456", initial: "pending", sending: true },
  { identity: "GUI-CLAIM-REJECT", token: "D".repeat(43), code: "11223344", initial: "pending", sending: false },
  { identity: "GUI-CLAIM-REJECTED", token: "E".repeat(43), code: "22334455", initial: "rejected", sending: false },
  { identity: "GUI-CLAIM-EXPIRED", token: "F".repeat(43), code: "33445566", initial: "expired", sending: false },
];
const sockets = new Set();
const rawSockets = new Set();
const actorTimers = new Set();
const actorTasks = new Set();
const stop = new AbortController();
const startedAt = Date.now();
let runtime, database, storage, retryTimer, adminCookie, closePromise;
let closing = false;

function close() {
  if (closePromise) return closePromise;
  closing = true;
  closePromise = (async () => {
    clearInterval(retryTimer);
    stop.abort();
    for (const timer of actorTimers) clearTimeout(timer);
    for (const socket of sockets) { try { socket.close(1000, "local fixture shutdown"); } catch {} }
    for (const socket of rawSockets) socket.terminate();
    await Promise.allSettled([...actorTasks]);
    try { await runtime?.dispose(); }
    finally { if (storage) await rm(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  })();
  return closePromise;
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    close().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
  });
}

async function api(path, { method = "GET", body, cookie, headers = {} } = {}) {
  const response = await runtime.dispatchFetch(`${origin}/api/v1/${path}`, {
    method,
    headers: { Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, data: await response.json(), headers: response.headers };
}
async function admin(path, options = {}) {
  if (!adminCookie) {
    const login = await api("admin/login", { method: "POST", body: { password } });
    assert.equal(login.status, 200, JSON.stringify(login.data));
    adminCookie = login.headers.get("Set-Cookie").split(";")[0];
  }
  return api(`admin/${path}`, { ...options, cookie: adminCookie });
}
async function decide(fixture, action) {
  const page = await admin("device-claims?limit=100");
  assert.equal(page.status, 200, JSON.stringify(page.data));
  const claim = page.data.items.find((item) => item.id === fixture.claim.claim_id);
  assert.ok(claim, `Missing public claim for ${fixture.identity}`);
  assert.equal(claim.pairing_code, fixture.code);
  const result = await admin(`device-claims/${claim.id}/${action}`, {
    method: "POST", body: { generation: claim.generation, pairing_code: fixture.code },
  });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(result.data.item.state, action === "approve" ? "approved" : action === "reject" ? "rejected" : "pending");
  fixture.claim = { ...fixture.claim, ...result.data.item, claim_id: claim.id };
  return result.data.item;
}

async function upgrade(fixture) {
  const url = new URL("/api/v1/device/ws", await runtime.ready);
  assert.equal(url.hostname, "127.0.0.1", "Simulators may only connect to this local Miniflare");
  url.protocol = "ws:";
  // Match the SQLite enrollment tests: own non-101 handshake cleanup rather
  // than leaving dispatchFetch's rejected WebSocket requests alive at disposal.
  return new Promise((resolve, reject) => {
    const ws = new NodeWebSocket(url, { handshakeTimeout: 4000, headers: {
      Authorization: `Bearer ${fixture.token}`, "X-Relay-Identity-Type": "sn",
      "X-Relay-Identity-Value": fixture.identity, "X-Relay-Claim-Code": fixture.code,
    } });
    rawSockets.add(ws);
    ws.once("close", () => rawSockets.delete(ws));
    ws.on("error", reject);
    ws.once("upgrade", () => {
      const [client, server] = Object.values(new LocalWebSocketPair());
      coupleWebSocket(ws, server).then(() => resolve(new LocalResponse(null, { status: 101, webSocket: client })), reject);
    });
    ws.once("unexpected-response", (request, response) => {
      const chunks = [];
      request.on("error", () => {});
      response.on("error", reject);
      response.socket?.on("error", () => {});
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: response.headers }));
        request.destroy();
        ws.terminate();
      });
    });
  });
}
async function expectClaim(fixture, status, state) {
  const response = await upgrade(fixture);
  assert.equal(response.status, status);
  assert.equal(Boolean(response.webSocket), false, "Unapproved claims must not acquire a socket or hello");
  const claim = await response.json();
  assert.equal(claim.state, state);
  assert.equal(claim.enrollment_pending, true);
  fixture.claim = claim;
  return claim;
}
function nextMessage(socket, predicate, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`Local GUI ${label} timeout`)), 4000);
    function finish(error, value) {
      clearTimeout(timer);
      socket.removeEventListener("message", receive);
      socket.removeEventListener("close", disconnected);
      stop.signal.removeEventListener("abort", disconnected);
      if (error) reject(error); else resolve(value);
    }
    function disconnected() { finish(new Error(`Local GUI ${label} interrupted`)); }
    function receive({ data }) {
      if (data === "p" || data === "q") return;
      try {
        const input = JSON.parse(data);
        if (input.type === "error") finish(new Error(input.error));
        else if (predicate(input)) finish(null, input);
      } catch (error) { finish(error); }
    }
    socket.addEventListener("message", receive);
    socket.addEventListener("close", disconnected);
    stop.signal.addEventListener("abort", disconnected, { once: true });
    if (stop.signal.aborted) disconnected();
  });
}
async function seedEvent(fixture, eventId, type, data, status = {}) {
  const ack = nextMessage(fixture.socket, (input) => input.type === "event_ack" && input.event_id === eventId, "event ACK");
  fixture.socket.send(JSON.stringify({ type: "event", recovered: false,
    event: { version: 1, device_id: fixture.claim.device_id, event_id: eventId, type, data, status } }));
  assert.equal((await ack).accepted, true);
}
async function actor(fixture) {
  if (closing || fixture.socket || fixture.connecting) return;
  fixture.connecting = true;
  try {
    const response = await upgrade(fixture);
    if (response.status !== 101) {
      const claim = await response.json();
      assert.ok([202, 403, 409, 410, 429].includes(response.status), JSON.stringify(claim));
      const state = claim.state || `HTTP ${response.status}`;
      if (fixture.lastState !== state && !closing) console.log(`[synthetic] ${fixture.identity}: ${state}; no device session`);
      fixture.lastState = state;
      if (claim.claim_id) fixture.claim = claim;
      return;
    }
    const socket = response.webSocket;
    if (closing) { socket.close(); return; }
    sockets.add(socket);
    fixture.socket = socket;
    let heartbeat;
    socket.addEventListener("error", () => {});
    socket.addEventListener("close", () => {
      sockets.delete(socket);
      clearInterval(heartbeat);
      actorTimers.delete(heartbeat);
      if (fixture.socket === socket) { fixture.socket = null; fixture.reported = false; }
    });
    socket.addEventListener("message", ({ data }) => {
      if (data === "p") { socket.send("q"); return; }
      if (data === "q") return;
      const input = JSON.parse(data);
      if (input.type !== "command") return;
      assert.equal(fixture.sending, true);
      const timer = setTimeout(() => {
        actorTimers.delete(timer);
        if (closing || fixture.socket !== socket || socket.readyState !== 1) return;
        socket.send(JSON.stringify({ type: "command_result", command_id: input.command.id, status: "submitted" }));
        console.log(`[synthetic] ${fixture.identity}: mock result submitted; no SMS API exists in this process`);
      }, 15000);
      actorTimers.add(timer);
    });
    const helloPromise = nextMessage(socket, (input) => input.type === "hello", "hello");
    socket.accept();
    const hello = await helloPromise;
    assert.equal(hello.protocol_version, 2);
    assert.equal(hello.reconciled, true);
    assert.equal(hello.device_id, fixture.claim.device_id);
    socket.send(JSON.stringify({ type: "ready", session_id: hello.session_id, heartbeat_seconds: 60,
      capabilities: fixture.sending ? ["event.report", "sms.send"] : ["event.report"],
      journal: { usable_slots: fixture.sending ? 16 : 0, quarantined_slots: 0 } }));
    heartbeat = setInterval(() => { if (!closing && socket.readyState === 1) socket.send("p"); }, 30000);
    actorTimers.add(heartbeat);
    fixture.events = (fixture.events || 0) + 1;
    await seedEvent(fixture, `gui-status-${fixture.events}`, "device.boot", { reason: "synthetic local GUI fixture; no SIM" }, {
      number: syntheticNumber, operator: "本地合成运营商（无 SIM）", network_state: "本地模拟；无蜂窝网络",
      rsrp_dbm: -90, uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
      traffic: { uplink_bytes: 2048, downlink_bytes: 4096 },
    });
    fixture.reported = true;
    fixture.lastState = "active";
    console.log(`[synthetic] ${fixture.identity}: approved reconnect, WSS hello/ready and synthetic status ACK`);
  } catch (error) {
    try { fixture.socket?.close(); } catch {}
    throw error;
  } finally { fixture.connecting = false; }
}
function retryActors() {
  for (const fixture of fixtures) {
    const task = actor(fixture).catch((error) => { if (!closing) console.error(`[synthetic] ${fixture.identity}: ${error.message}`); });
    actorTasks.add(task);
    task.finally(() => actorTasks.delete(task));
  }
}
async function waitForReport(fixture) {
  const deadline = Date.now() + 12000;
  while (!fixture.reported && Date.now() < deadline) await delay(100);
  assert.equal(fixture.reported, true, `${fixture.identity} did not automatically reconnect/report after public approval`);
  const page = await admin(`events?device_id=${encodeURIComponent(fixture.claim.device_id)}`);
  assert.equal(page.status, 200, JSON.stringify(page.data));
  assert.ok(page.data.items.some((item) => item.status?.number === syntheticNumber), "Synthetic status must be visible through the public admin API");
}
async function smokeCheck() {
  const approve = fixtures.find(({ identity }) => identity === "GUI-CLAIM-APPROVE");
  const reject = fixtures.find(({ identity }) => identity === "GUI-CLAIM-REJECT");
  const unauthorized = await api("admin/device-claims");
  assert.equal(unauthorized.status, 401);
  const premature = await api("events", { method: "POST", headers: { Authorization: `Bearer ${approve.token}` },
    body: { version: 1, device_id: approve.claim.device_id, event_id: "gui-before-approval", type: "device.test", data: {} } });
  assert.equal(premature.status, 401);
  const wrongCode = await admin(`device-claims/${approve.claim.claim_id}/approve`, {
    method: "POST", body: { generation: approve.claim.generation, pairing_code: "99999999" },
  });
  assert.equal(wrongCode.status, 409);
  assert.equal(await database.prepare("SELECT id FROM device_registry WHERE id = ?").bind(approve.claim.device_id).first(), null);
  await decide(approve, "approve");
  await waitForReport(approve); // Wait for the normal retry loop, not a forced socket/registry setup.
  await decide(reject, "reject");
  await expectClaim(reject, 403, "rejected");
  for (const fixture of [reject, ...fixtures.filter(({ initial }) => ["rejected", "expired"].includes(initial))]) {
    const generation = fixture.claim.generation;
    const reopened = await decide(fixture, "reopen");
    assert.equal(reopened.generation, generation + 1);
    await expectClaim(fixture, 202, "pending");
    await decide(fixture, "approve");
    await waitForReport(fixture);
  }
  console.log("GUI smoke passed: pending has no authority; exact-code approval, reject, expired/rejected reopen, generation increment and automatic WSS/status reporting use public APIs. No real SMS or external delivery.");
}

try {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("src/index.js", root))], bundle: true, write: false,
    format: "esm", platform: "browser", target: "es2022", external: ["cloudflare:*"],
  });
  storage = await mkdtemp(join(tmpdir(), "air780e-ws-gui-"));
  const staticFiles = new Map([
    ["/", ["index.html", "text/html; charset=utf-8"]],
    ["/index.html", ["index.html", "text/html; charset=utf-8"]],
    ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
    ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ]);
  runtime = new Miniflare({ ...convertV4MiniflareOptions({
    name: "ws-gui-local", modules: true, script: bundle.outputFiles[0].text,
    compatibilityDate: "2025-11-01", host: "127.0.0.1", port: 8794,
    // All resource paths are unique to this invocation, never .wrangler state.
    resourcePersistencePath: join(storage, "resources"), resourceTmpPath: join(storage, "runtime"),
    d1Databases: ["DB"], durableObjects: { DEVICE_SESSION: { className: "DeviceSession", useSQLite: true } },
    ratelimits: { RELAY_REGISTRATION_LIMIT: { namespace_id: "1", simple: { limit: 100, period: 60 } } },
    bindings: { ADMIN_PASSWORD: password, APP_SECRET: "local-gui-secret-not-used-in-production-at-least-32", SMS_COMMAND_TTL_SECONDS: "60" },
    serviceBindings: { ASSETS: async (request) => {
      const file = staticFiles.get(new URL(request.url).pathname);
      if (!file) return new LocalResponse("Not found", { status: 404 });
      return new LocalResponse(await readFile(new URL(`public/${file[0]}`, root)), {
        headers: { "Content-Type": file[1], "Cache-Control": "no-store" },
      });
    } },
    outboundService: () => { throw new Error("External delivery is disabled for local GUI verification"); },
    cf: false, telemetry: { enabled: false }, log: new Log(LogLevel.ERROR),
  }), unsafeEnableSharedStorage: false });
  assert.equal((await runtime.ready).origin, origin);
  database = await runtime.getD1Database("DB");
  const migrations = (await readdir(new URL("migrations/", root))).filter((name) => name.endsWith(".sql")).sort();
  assert.ok(migrations.includes("0005_device_claims.sql"));
  for (const name of migrations) {
    const schema = await readFile(new URL(`migrations/${name}`, root), "utf8");
    await database.batch(splitMigrationSql(schema).map((sql) => database.prepare(sql)));
  }
  for (const fixture of fixtures) await expectClaim(fixture, 202, "pending");
  assert.equal((await database.prepare("SELECT COUNT(*) AS n FROM device_registry").first()).n, 0);
  assert.equal((await database.prepare("SELECT COUNT(*) AS n FROM relay_records WHERE key GLOB 'devices:*'").first()).n, 0);
  for (const fixture of fixtures.filter(({ initial }) => initial === "active")) {
    // Even the pre-approved demonstration devices go through public admission
    // and exact-code admin approval; never seed an active token/registry in D1.
    await decide(fixture, "approve");
    const renamed = await admin(`devices/${fixture.claim.device_id}`, { method: "PUT", body: { name: fixture.name, enabled: true } });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.data));
    await actor(fixture);
  }
  const rejected = fixtures.find(({ initial }) => initial === "rejected");
  await decide(rejected, "reject");
  await expectClaim(rejected, 403, "rejected");
  const expired = fixtures.find(({ initial }) => initial === "expired");
  const expiresAt = Math.floor(Date.now() / 1000) - 60;
  const createdAt = new Date((expiresAt - 86400) * 1000).toISOString();
  // Trusted fixture-only clock aging. The claim/token digest came from the
  // public gate, and reopening/approval still require the public admin API.
  await database.prepare("UPDATE device_claims SET created_at = ?, updated_at = ?, expires_at = ? WHERE id = ? AND state = 'pending'")
    .bind(createdAt, createdAt, expiresAt, expired.claim.claim_id).run();
  await expectClaim(expired, 410, "expired");
  const readonly = fixtures.find(({ identity }) => identity === "GUI-WS-READONLY");
  await seedEvent(readonly, "gui-history-sms", "sms.received", { sender: syntheticNumber, content: "仅用于本地 GUI 验收的合成短信；无 SIM、无真实短信服务。" });
  const page = await admin("device-claims?limit=100");
  assert.equal(page.status, 200, JSON.stringify(page.data));
  assert.deepEqual(page.data.items.map(({ state }) => state).sort(), ["expired", "pending", "pending", "rejected"]);
  console.log(JSON.stringify({ url: `${origin}/`, password, storage: "isolated temporary; deleted on shutdown",
    external_delivery: "disabled", synthetic_sms_number: syntheticNumber, retry_seconds: retryMs / 1000, migrations,
    fixtures: fixtures.map((fixture) => ({ identity_type: "sn", identity: fixture.identity, pairing_code: fixture.code,
      state: fixture.initial, claim_id: fixture.claim.claim_id, device_id: fixture.claim.device_id, generation: fixture.claim.generation,
      simulated_sms_send: fixture.sending, ...(fixture.name ? { name: fixture.name } : {}) })) }, null, 2));
  console.log("Only the two demonstration devices are pre-approved. Browser approval/reject/reopen fixtures remain untouched; mock serial pairing codes above are synthetic strings (keep leading zeroes). Approved simulators retry within 5 seconds; mock send results take 15 seconds. Ctrl+C stops and deletes this isolated fixture.");
  retryTimer = setInterval(retryActors, retryMs);
  if (smoke) { await smokeCheck(); await close(); }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  await close();
}
