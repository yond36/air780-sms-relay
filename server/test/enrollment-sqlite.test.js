import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readFileSync, readdirSync } from "node:fs";
import { build } from "esbuild";
import { convertV4MiniflareOptions, coupleWebSocket, Log, LogLevel, Miniflare, Response as LocalResponse, WebSocketPair as LocalWebSocketPair } from "miniflare";
import NodeWebSocket from "ws";
import worker from "../src/index.js";
import { dataStore, DEVICE_CLAIM_TTL_SECONDS, expireDeviceClaims } from "../src/db.js";
import { activateSmsSession, nextSmsCommand, queueSms } from "../src/sms.js";
import { digest, newToken } from "../src/security.js";
import { keys } from "../src/store.js";
import { clock, SQLiteD1 } from "./helpers/d1-sqlite.js";
import { splitMigrationSql } from "./helpers/migration-sql.js";

const workerName = "enrollment-sqlite-test";
const adminPassword = "sqlite-local-test-password";

function nextMessage(socket, type) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.removeEventListener("message", receive);
      reject(new Error(`Timed out waiting for WebSocket ${type}`));
    }, 4000);
    function receive(event) {
      const value = JSON.parse(event.data);
      if (value.type !== type) return;
      clearTimeout(timer);
      socket.removeEventListener("message", receive);
      resolve(value);
    }
    socket.addEventListener("message", receive);
  });
}

async function fixture(t, limit = 100) {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("../src/index.js", import.meta.url))],
    bundle: true, write: false, format: "esm", platform: "browser", target: "es2022", external: ["cloudflare:*"],
  });
  const runtime = new Miniflare(convertV4MiniflareOptions({
    workers: [{
      name: workerName, script: bundle.outputFiles[0].text, modules: true, compatibilityDate: "2025-11-01",
      d1Databases: ["DB"],
      durableObjects: { DEVICE_SESSION: { className: "DeviceSession", useSQLite: true } },
      ratelimits: { RELAY_REGISTRATION_LIMIT: { namespace_id: "1", simple: { limit, period: 60 } } },
      bindings: { ADMIN_PASSWORD: adminPassword, APP_SECRET: "a-local-sqlite-test-secret-with-over-32-characters" },
      outboundService: async () => { throw new Error("Enrollment tests must not send external requests"); },
    }],
    cf: false, log: new Log(LogLevel.ERROR),
  }));
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => new Promise((resolve) => {
      if (socket.readyState === 3) return resolve();
      const timer = setTimeout(resolve, 500);
      socket.addEventListener("close", () => { clearTimeout(timer); resolve(); }, { once: true });
      try { socket.close(); } catch { clearTimeout(timer); resolve(); }
    })));
    await runtime.dispose();
  });
  const database = await runtime.getD1Database("DB");
  const directory = new URL("../migrations/", import.meta.url);
  for (const file of readdirSync(directory).filter((name) => name.endsWith(".sql")).sort()) {
    const schema = readFileSync(new URL(file, directory), "utf8");
    await database.batch(splitMigrationSql(schema).map((sql) => database.prepare(sql)));
  }
  let adminCookie;
  async function admin(path, { method = "GET", body } = {}) {
    if (!adminCookie) {
      const login = await runtime.dispatchFetch("http://relay.test/api/v1/admin/login", {
        method: "POST", headers: { "Content-Type": "application/json", Origin: "http://relay.test" },
        body: JSON.stringify({ password: adminPassword }),
      });
      assert.equal(login.status, 200);
      adminCookie = login.headers.get("Set-Cookie").split(";")[0];
    }
    const response = await runtime.dispatchFetch(`http://relay.test/api/v1/admin/${path}`, {
      method, headers: { Cookie: adminCookie, Origin: "http://relay.test", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }
  async function approve(claimId) {
    const page = await admin("device-claims");
    const claim = page.data.items.find((item) => item.id === claimId);
    assert.ok(claim);
    const result = await admin(`device-claims/${claim.id}/approve`, {
      method: "POST", body: { generation: claim.generation, pairing_code: claim.pairing_code },
    });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    return result.data.item;
  }
  async function rawUpgrade(path, headers) {
    const url = new URL(path, await runtime.ready);
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), "tests only connect to local Miniflare");
    url.protocol = "ws:";
    // Miniflare's dispatchFetch adapter leaves the request behind on a non-101
    // handshake. Own its rejection cleanup so pending/denied upgrades cannot
    // emit late ECONNRESET errors when the isolated runtime is disposed.
    return new Promise((resolve, reject) => {
      const ws = new NodeWebSocket(url, { headers: { Host: "relay.test", ...headers } });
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
  function upgrade(identity, token, deviceId, code = "01234567") {
    const query = deviceId === undefined ? "" : `?${new URLSearchParams({ device_id: deviceId })}`;
    return rawUpgrade(`/api/v1/device/ws${query}`, {
      Authorization: `Bearer ${token}`, "X-Relay-Identity-Type": "sn", "X-Relay-Identity-Value": identity,
      ...(code === null ? {} : { "X-Relay-Claim-Code": code }),
    });
  }
  async function connect(identity, token, deviceId) {
    let response = await upgrade(identity, token, deviceId);
    if (response.status === 202) {
      const claim = await response.json();
      assert.equal(Boolean(response.webSocket), false);
      await approve(claim.claim_id);
      response = await upgrade(identity, token, deviceId);
    }
    assert.equal(response.status, 101, response.status === 101 ? "" : await response.text());
    const socket = response.webSocket;
    sockets.push(socket);
    socket.addEventListener("error", () => {});
    const pending = nextMessage(socket, "hello");
    socket.accept();
    const hello = await pending;
    assert.equal(hello.protocol_version, 2);
    assert.equal(hello.reconciled, true);
    assert.match(hello.session_id, /^[A-Za-z0-9_-]{43}$/);
    return { socket, hello };
  }
  return { runtime, database, upgrade, rawUpgrade, connect, admin, approve };
}

async function claimFixture(t) {
  // Explicitly upgrade 0004 here, independent of other test owners' migration list.
  const db = new SQLiteD1({ through: "0004_permanent_sms.sql" });
  t.after(() => db.close());
  const schema = readFileSync(new URL("../migrations/0005_device_claims.sql", import.meta.url), "utf8");
  await db.batch(splitMigrationSql(schema).map((sql) => db.prepare(sql)));
  const env = {
    DB: db, ADMIN_PASSWORD: adminPassword, APP_SECRET: "only-a-local-claim-test-secret-at-least-32-characters",
    RELAY_REGISTRATION_LIMIT: { async limit() { return { success: true }; } },
  };
  const store = dataStore(env);
  let cookie;
  async function request(path, { method = "GET", body, token, code, admin = false, origin } = {}) {
    const background = [];
    const response = await worker.fetch(new Request(`https://relay.test${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(code === undefined ? {} : { "X-Relay-Claim-Code": code }),
        ...(admin && cookie ? { Cookie: cookie } : {}),
        ...(origin === undefined ? {} : { Origin: origin }),
      }, body: body === undefined ? undefined : JSON.stringify(body),
    }), env, { waitUntil(task) { background.push(task); } });
    await Promise.all(background);
    return { status: response.status, data: await response.json(), headers: response.headers };
  }
  async function login() {
    const result = await request("/api/v1/admin/login", { method: "POST", body: { password: adminPassword } });
    assert.equal(result.status, 200);
    cookie = result.headers.get("Set-Cookie").split(";")[0];
  }
  function submit(identity, token, code = "00123456") {
    return request("/api/v1/devices/register", {
      method: "POST", token, code, body: { version: 1, identity_type: "sn", identity_value: identity },
    });
  }
  function decision(claim, action, extra = {}) {
    return request(`/api/v1/admin/device-claims/${claim.id}/${action}`, {
      method: "POST", admin: true, body: { generation: claim.generation, pairing_code: claim.pairing_code }, ...extra,
    });
  }
  const saved = (id) => db.row("SELECT * FROM device_claims WHERE id = ?", id);
  return { db, env, store, request, login, submit, decision, saved };
}

test("D1 HTTP/header enrollment and WSS session reconstruction share durable authority", { timeout: 60_000 }, async (t) => {
  const { runtime, database, upgrade, rawUpgrade, connect, approve } = await fixture(t);
  let cookie;
  async function request(path, { method = "GET", body, token, admin = false, code } = {}) {
    const response = await runtime.dispatchFetch(`http://relay.test${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(code === undefined ? {} : { "X-Relay-Claim-Code": code }),
        ...(admin && cookie ? { Cookie: cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, headers: response.headers, data: await response.json() };
  }
  const login = await request("/api/v1/admin/login", { method: "POST", body: { password: adminPassword } });
  assert.equal(login.status, 200);
  cookie = login.headers.get("Set-Cookie").split(";")[0];
  const register = (identity, token) => request("/api/v1/devices/register", {
    method: "POST", token, code: "01234567", body: { version: 1, identity_type: "sn", identity_value: identity },
  });

  await t.test("unapproved WSS and legacy HTTP share a digest-only claim without socket, hello or event authority", async () => {
    const identity = "SQLITE-WSS-PENDING";
    const token = newToken();
    assert.equal((await upgrade(identity, token, undefined, null)).status, 400);
    assert.equal((await upgrade(identity, token, undefined, "1234567")).status, 400);
    const response = await upgrade(identity, token);
    assert.equal(response.status, 202);
    assert.equal(Boolean(response.webSocket), false);
    assert.equal(response.headers.get("Retry-After"), "60");
    const claim = await response.json();
    assert.equal(claim.state, "pending");
    assert.equal(claim.generation, 1);
    const http = await register(identity, token);
    assert.equal(http.status, 202);
    assert.equal(http.data.claim_id, claim.claim_id);
    assert.equal(http.data.expires_at, claim.expires_at);
    assert.equal(await database.prepare("SELECT id FROM device_registry WHERE id = ?").bind(claim.device_id).first(), null);
    assert.equal(await database.prepare("SELECT key FROM relay_records WHERE key = ?").bind(`devices:${claim.device_id}`).first(), null);
    const saved = await database.prepare("SELECT * FROM device_claims WHERE id = ?").bind(claim.claim_id).first();
    assert.equal(saved.token_hash, await digest(token));
    assert.equal(saved.expires_at - Math.floor(Date.parse(saved.created_at) / 1000), DEVICE_CLAIM_TTL_SECONDS);
    assert.ok(!JSON.stringify(saved).includes(token));
    const event = { version: 1, device_id: claim.device_id, event_id: "not-approved", type: "sms.received", data: { sender: "10086", content: "must not ingest" } };
    assert.equal((await request("/api/v1/events", { method: "POST", token, body: event })).status, 401);
    assert.equal((await database.prepare("SELECT COUNT(*) AS count FROM sms_messages").first()).count, 0);
  });

  await t.test("concurrent claims, first report and admin changes preserve the D1 binding", async () => {
    const identity = "SQLITE-CONCURRENT";
    const tokens = Array.from({ length: 6 }, () => newToken());
    const attempts = await Promise.all(tokens.map((token) => register(identity, token)));
    assert.deepEqual(attempts.map(({ status }) => status).sort(), [202, 202, 202, 429, 429, 429]);
    assert.equal((await database.prepare("SELECT COUNT(*) AS count FROM device_registry").first()).count, 0);
    const winner = attempts.findIndex(({ status }) => status === 202);
    const token = tokens[winner];
    const id = attempts[winner].data.device_id;
    const eventBeforeApproval = { version: 1, device_id: id, event_id: "not-approved", type: "device.test", data: { reason: "must not accept" } };
    assert.equal((await request("/api/v1/events", { method: "POST", body: eventBeforeApproval, token })).status, 401);
    await approve(attempts[winner].data.claim_id);
    const other = attempts.find((attempt, index) => index !== winner && attempt.status === 202);
    const stale = await request(`/api/v1/admin/device-claims/${other.data.claim_id}/approve`, {
      method: "POST", admin: true, body: { generation: other.data.generation, pairing_code: "01234567" },
    });
    assert.equal(stale.status, 409);
    const record = await database.prepare("SELECT token_hash, deleted FROM device_registry WHERE id = ?").bind(id).first();
    assert.deepEqual(record, { token_hash: await digest(token), deleted: 0 });
    const event = { version: 1, device_id: id, event_id: "first", type: "device.test", data: { reason: "SQLite verification" } };
    assert.equal((await request("/api/v1/events", { method: "POST", body: event, token })).status, 202);
    const path = `/api/v1/admin/devices/${id}`;
    assert.equal((await request(path, { admin: true })).data.item.identity_value, identity);
    assert.equal((await register(identity, token)).status, 200);
    assert.equal((await request("/api/v1/events", { method: "POST", body: event, token })).status, 200);
    assert.equal((await request(path, { method: "PUT", admin: true, body: { name: "设备一", enabled: false } })).status, 200);
    assert.equal((await register(identity, token)).status, 403);
    assert.equal((await upgrade(identity, token, id)).status, 403);
    assert.equal((await request(path, { method: "PUT", admin: true, body: { name: "设备一", enabled: true } })).status, 200);
    assert.equal((await request(`${path}/rebind`, { method: "POST", admin: true })).data.item.enrollment_pending, true);
    assert.equal((await register(identity, token)).status, 409);
    assert.equal((await upgrade(identity, token, id)).status, 409);
    const replacement = newToken();
    const rebound = await connect(identity, replacement, id);
    assert.equal(rebound.hello.device_id, id);
    assert.deepEqual((await register(identity, replacement)).data, { ok: true, device_id: id });
    assert.equal((await request(path, { admin: true })).data.item.name, "设备一");
    assert.equal((await request(path, { method: "DELETE", admin: true })).status, 200);
    const restored = await register(identity, replacement);
    assert.equal(restored.status, 202);
    assert.equal((await upgrade(identity, replacement, id)).status, 202);
    assert.equal((await database.prepare("SELECT deleted FROM device_registry WHERE id = ?").bind(id).first()).deleted, 1);
    const restoreClaim = (await request("/api/v1/admin/device-claims", { admin: true })).data.items.find((item) => item.id === restored.data.claim_id);
    assert.equal(restoreClaim.purpose, "restore");
    await approve(restoreClaim.id);
    assert.equal((await register(identity, replacement)).status, 200);
    assert.equal((await database.prepare("SELECT deleted FROM device_registry WHERE id = ?").bind(id).first()).deleted, 0);
  });

  await t.test("first header-only WSS bootstraps without a device ID or HTTP registration", async () => {
    const identity = "sqlite-header-bootstrap";
    const token = newToken();
    const { hello } = await connect(identity, token);
    const id = `auto~${await digest(`sn:${identity.toUpperCase()}`)}`;
    assert.equal(hello.device_id, id);
    const record = await database.prepare("SELECT * FROM device_registry WHERE id = ?").bind(id).first();
    assert.equal(record.token_hash, await digest(token));
    assert.equal(record.command_session, hello.session_id);
    assert.equal(record.credential_version, 1);
    assert.equal(JSON.parse(record.device_json).identity_value, identity.toUpperCase());
    assert.ok(!JSON.stringify(record).includes(token));
    const header = { Upgrade: "websocket", Authorization: `Bearer ${token}` };
    const missingIdentity = await rawUpgrade("/api/v1/device/ws", header);
    assert.equal(missingIdentity.status, 400);
    await missingIdentity.text();
    const queryCredential = await rawUpgrade(`/api/v1/device/ws?identity_type=sn&identity_value=${identity}&token=${token}`, {});
    assert.equal(queryCredential.status, 401);
    await queryCredential.text();
    assert.equal((await upgrade(identity, token, "different-device")).status, 403);
    assert.equal((await upgrade(identity, newToken(), id)).status, 409);
    assert.equal((await database.prepare("SELECT COUNT(*) AS count FROM device_registry WHERE id = ?").bind(id).first()).count, 1);
  });

  await t.test("authenticated existing identity bypasses registration/projection writes on WSS and HTTP reconnect", async () => {
    const identity = "SQLITE-FAST-AUTH";
    const token = newToken();
    const first = await connect(identity, token);
    const id = first.hello.device_id;
    const before = await database.prepare("SELECT * FROM device_registry WHERE id = ?").bind(id).first();
    // These projections are written by store.registerDevice, never by session
    // activation. The trigger proves an authenticated reconnect skips that batch.
    await database.prepare(`CREATE TRIGGER reject_fast_auth_projection BEFORE UPDATE ON relay_records
      WHEN NEW.key IN ('devices:${id}', 'device-tokens:${id}')
      BEGIN SELECT RAISE(ABORT, 'needless enrollment projection write'); END`).run();
    try {
      const reconnect = await connect(identity, token, id);
      assert.notEqual(reconnect.hello.session_id, first.hello.session_id);
      assert.equal((await register(identity, token)).status, 200);
      const after = await database.prepare("SELECT * FROM device_registry WHERE id = ?").bind(id).first();
      assert.equal(after.device_json, before.device_json);
      assert.equal(after.token_hash, before.token_hash);
      assert.equal(after.credential_version, before.credential_version);
      assert.equal(after.command_session, reconnect.hello.session_id);
    } finally {
      await database.prepare("DROP TRIGGER reject_fast_auth_projection").run();
    }
  });

  await t.test("failed durable activation returns no upgrade and leaves the previous session usable", async () => {
    const identity = "SQLITE-ACTIVATION-ROLLBACK";
    const token = newToken();
    const first = await connect(identity, token);
    const id = first.hello.device_id;
    const before = await database.prepare("SELECT * FROM device_registry WHERE id = ?").bind(id).first();
    await database.prepare(`CREATE TRIGGER reject_session_activation BEFORE UPDATE OF command_session ON device_registry
      WHEN NEW.id = '${id}' AND NEW.command_session IS NOT OLD.command_session
      BEGIN SELECT RAISE(ABORT, 'local activation rollback'); END`).run();
    try {
      const failed = await upgrade(identity, token, id);
      assert.equal(failed.status, 503);
      assert.equal(Boolean(failed.webSocket), false);
      assert.deepEqual(await database.prepare("SELECT * FROM device_registry WHERE id = ?").bind(id).first(), before);
      const event = { version: 1, device_id: id, event_id: "session-survived-rollback", type: "device.test", data: { reason: "local activation failure" } };
      const accepted = nextMessage(first.socket, "event_ack");
      first.socket.send(JSON.stringify({ type: "event", recovered: false, event }));
      assert.equal((await accepted).event_id, event.event_id);
    } finally {
      await database.prepare("DROP TRIGGER reject_session_activation").run();
    }
    const retried = await connect(identity, token, id);
    assert.notEqual(retried.hello.session_id, first.hello.session_id);
    assert.equal((await database.prepare("SELECT command_session FROM device_registry WHERE id = ?").bind(id).first()).command_session, retried.hello.session_id);
  });

  await t.test("hibernated sessions retain attachment/session without a second activation", async () => {
    const identity = "SQLITE-SESSION";
    const token = newToken();
    const { socket, hello } = await connect(identity, token);
    const id = hello.device_id;
    const record = await database.prepare("SELECT * FROM device_registry WHERE id = ?").bind(id).first();
    socket.send(JSON.stringify({ type: "ready", session_id: hello.session_id, capabilities: ["sms.send"], journal: { usable_slots: 14, quarantined_slots: 2 } }));
    const event = { version: 1, device_id: id, event_id: "session-event", type: "device.test", data: { reason: "Session reconstruction" } };
    const firstAck = nextMessage(socket, "event_ack");
    socket.send(JSON.stringify({ type: "event", recovered: false, event }));
    assert.equal((await firstAck).accepted, true);
    await runtime.unsafeEvictDurableObject(workerName, "DeviceSession", { name: id, webSockets: "hibernate" });
    socket.send(JSON.stringify({ type: "ready", session_id: hello.session_id, capabilities: ["sms.send"], journal: { usable_slots: 14, quarantined_slots: 2 } }));
    const replayAck = nextMessage(socket, "event_ack");
    socket.send(JSON.stringify({ type: "event", recovered: false, event }));
    assert.deepEqual(await replayAck, { type: "event_ack", ok: true, accepted: true, event_id: event.event_id });
    assert.equal((await register(identity, token)).status, 200);
    assert.deepEqual(await database.prepare("SELECT * FROM device_registry WHERE id = ?").bind(id).first(), record);
    const saved = await database.prepare("SELECT COUNT(*) AS count FROM relay_records WHERE key = ?").bind(`events:${id}:${event.event_id}`).first();
    assert.equal(saved.count, 1);
    assert.equal((await request("/api/v1/events", { method: "POST", body: event, token })).status, 200);
  });
});

test("fresh WSS enrollment uses the source limiter but authenticated reconnects do not", { timeout: 30_000 }, async (t) => {
  const { upgrade, connect, database } = await fixture(t, 1);
  const identity = "SQLITE-ONE-LIMITED-CLAIM";
  const token = newToken();
  const first = await connect(identity, token);
  const limited = await upgrade("SQLITE-SECOND-LIMITED-CLAIM", newToken());
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("Retry-After"), "60");
  assert.equal((await database.prepare("SELECT COUNT(*) AS count FROM device_registry").first()).count, 1);
  const reconnect = await connect(identity, token, first.hello.device_id);
  assert.notEqual(reconnect.hello.session_id, first.hello.session_id);
  assert.equal((await database.prepare("SELECT COUNT(*) AS count FROM device_registry").first()).count, 1);
});

test("claim decisions require admin, same origin, exact code and generation; approval retries preserve active sessions and commands", async (t) => {
  const fx = await claimFixture(t);
  const token = newToken();
  const first = await fx.submit("LOCAL-ADMIN-CLAIM", token);
  assert.equal(first.status, 202);
  const claim = fx.saved(first.data.claim_id);
  assert.equal((await fx.request("/api/v1/admin/device-claims")).status, 401);
  assert.equal((await fx.decision(claim, "approve")).status, 401);
  assert.equal(fx.db.row("SELECT COUNT(*) AS n FROM device_registry").n, 0);
  assert.equal((await fx.request("/api/v1/device/command-results", {
    method: "POST", token, body: { device_id: claim.device_id, command_id: crypto.randomUUID(), status: "submitted" },
  })).status, 401);
  await assert.rejects(queueSms(fx.env, { request_id: crypto.randomUUID(), device_id: claim.device_id, to: "10086", content: "not approved" }), (error) => error.status === 404);
  assert.equal(fx.db.row("SELECT COUNT(*) AS n FROM sms_commands").n, 0);
  await fx.login();
  assert.equal((await fx.decision(claim, "approve", { origin: "https://other.test" })).status, 403);
  assert.equal((await fx.decision({ ...claim, pairing_code: "00123457" }, "approve")).status, 409);
  assert.equal((await fx.decision({ ...claim, generation: 2 }, "approve")).status, 409);
  const page = await fx.request("/api/v1/admin/device-claims", { admin: true });
  assert.equal(page.data.items[0].id, claim.id);
  assert.equal(page.data.items[0].purpose, "initial");
  assert.equal(page.data.items[0].expected_deleted, null);
  assert.equal(page.data.items[0].expected_credential_version, 0);
  assert.equal(Object.hasOwn(page.data.items[0], "token_hash"), false);
  assert.ok(!JSON.stringify(page.data).includes(token));
  assert.deepEqual((await fx.request("/api/v1/admin/claims", { admin: true })).data, page.data);
  const approved = await fx.decision(claim, "approve");
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  assert.equal(approved.data.item.state, "approved");
  assert.equal(approved.data.item.approved_credential_version, 1);
  const record = await fx.store.getDeviceRecord(claim.device_id);
  assert.equal(record.hash, await digest(token));
  assert.equal(record.commandSession, null);
  assert.equal((await fx.store.get(keys.device(claim.device_id), "json")).enrollment_pending, false);
  assert.deepEqual(await fx.store.get(keys.deviceToken(claim.device_id), "json"), { hash: record.hash });
  const session = newToken();
  await activateSmsSession(fx.env, claim.device_id, record.hash, session);
  const queued = await queueSms(fx.env, { request_id: crypto.randomUUID(), device_id: claim.device_id, to: "10086", content: "local simulated command" });
  await nextSmsCommand(fx.env, claim.device_id, record.hash, session);
  const before = {
    registry: fx.db.rows("SELECT * FROM device_registry"), records: fx.db.rows("SELECT * FROM relay_records"), commands: fx.db.rows("SELECT * FROM sms_commands"),
  };
  assert.equal((await fx.decision(claim, "approve")).status, 200);
  assert.deepEqual(fx.db.rows("SELECT * FROM device_registry"), before.registry);
  assert.deepEqual(fx.db.rows("SELECT * FROM relay_records"), before.records);
  assert.deepEqual(fx.db.rows("SELECT * FROM sms_commands"), before.commands);
  assert.equal(fx.db.row("SELECT status FROM sms_commands WHERE id = ?", queued.command.id).status, "dispatched");
  fx.env.RELAY_REGISTRATION_LIMIT = { async limit() { throw new Error("active auth must bypass limiter"); } };
  assert.equal((await fx.request("/api/v1/devices/register", {
    method: "POST", token, body: { version: 1, identity_type: "sn", identity_value: "LOCAL-ADMIN-CLAIM" },
  })).status, 200, "old active firmware does not need a pairing header");
  assert.ok(fx.db.sessions.every((mode) => mode === "first-primary"));
});

test("claim retries never extend 24-hour expiry or reopen rejection; explicit reopen increments generation only", async (t) => {
  const fx = await claimFixture(t);
  const time = clock(t);
  await fx.login();
  const token = newToken();
  const first = await fx.submit("LOCAL-FIXED-EXPIRY", token);
  let claim = fx.saved(first.data.claim_id);
  const deadline = claim.expires_at;
  assert.equal(deadline, time.seconds() + 86400);
  time.advance(12 * 60 * 60 * 1000);
  await fx.login();
  assert.equal((await fx.submit("local-fixed-expiry", token)).data.claim_id, claim.id);
  assert.equal(fx.saved(claim.id).expires_at, deadline);
  assert.equal((await fx.submit("LOCAL-FIXED-EXPIRY", token, "00123457")).status, 409);
  assert.equal((await fx.decision(claim, "reject")).status, 200);
  assert.equal((await fx.decision(claim, "reject")).status, 200);
  assert.equal((await fx.submit("LOCAL-FIXED-EXPIRY", token)).status, 403);
  assert.equal(fx.saved(claim.id).expires_at, deadline);
  const reopened = await fx.decision(claim, "reopen");
  assert.equal(reopened.status, 200, JSON.stringify(reopened.data));
  assert.equal(reopened.data.item.generation, 2);
  assert.equal(reopened.data.item.expires_at, time.seconds() + 86400);
  assert.equal((await fx.decision(claim, "approve")).status, 409);
  claim = fx.saved(claim.id);
  assert.equal((await fx.decision(claim, "reopen")).status, 409, "pending is not reopenable");
  time.advance(86400 * 1000);
  await fx.login();
  const expiredPage = await fx.request("/api/v1/admin/device-claims?state=expired", { admin: true });
  assert.equal(expiredPage.data.items[0].state, "expired", "reads enforce expiry before a cron sweep");
  assert.equal((await fx.submit("LOCAL-FIXED-EXPIRY", token)).status, 410);
  assert.equal((await fx.decision(claim, "approve")).status, 410);
  assert.equal(fx.saved(claim.id).expires_at, claim.expires_at);
  assert.equal((await fx.decision(claim, "reopen")).status, 200);
  claim = fx.saved(claim.id);
  assert.equal(claim.generation, 3);
  assert.equal(claim.token_hash, await digest(token));
  assert.equal(claim.pairing_code, "00123456");
  assert.equal(claim.created_at, first.data.created_at || new Date((deadline - 86400) * 1000).toISOString());
  assert.equal((await fx.decision(claim, "approve")).status, 200);
  assert.equal(fx.db.row("SELECT COUNT(*) AS n FROM device_claims").n, 1);
});

test("concurrent pending candidates are bounded and competing approvals have only one registry CAS winner", async (t) => {
  const fx = await claimFixture(t);
  await fx.login();
  const repeatedToken = newToken();
  const repeated = await Promise.all(Array.from({ length: 5 }, () => fx.submit("LOCAL-SAME-CLAIM", repeatedToken)));
  assert.ok(repeated.every(({ status }) => status === 202));
  assert.equal(new Set(repeated.map(({ data }) => data.claim_id)).size, 1, "the absent-registry NULL snapshot is unique too");
  const tokens = Array.from({ length: 7 }, () => newToken());
  const attempts = await Promise.all(tokens.map((token) => fx.submit("LOCAL-CAS-WINNER", token)));
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [202, 202, 202, 429, 429, 429, 429]);
  const claims = attempts.filter(({ status }) => status === 202).map(({ data }) => fx.saved(data.claim_id));
  const decisions = await Promise.all(claims.map((claim) => fx.decision(claim, "approve")));
  assert.deepEqual(decisions.map(({ status }) => status).sort(), [200, 409, 409]);
  const winner = claims[decisions.findIndex(({ status }) => status === 200)];
  assert.equal((await fx.store.getDeviceRecord(winner.device_id)).hash, winner.token_hash);
  assert.equal(fx.db.row("SELECT COUNT(*) AS n FROM device_registry").n, 1);
  assert.equal(fx.db.row("SELECT COUNT(*) AS n FROM device_claims WHERE state = 'approved'").n, 1);
  assert.equal((await fx.submit("LOCAL-CAS-WINNER", newToken())).status, 409, "active mismatched tokens cannot add claims");
});

test("global and retained pending capacity are enforced atomically; expiry sweeps are bounded", async (t) => {
  const fx = await claimFixture(t);
  const time = clock(t);
  const insert = fx.db.sqlite.prepare(`INSERT INTO device_claims
    (id, device_id, identity_type, identity_value, token_hash, pairing_code, purpose, state, generation,
      expected_credential_version, expected_deleted, created_at, updated_at, expires_at)
    VALUES (?, ?, 'sn', ?, ?, '00123456', 'initial', 'pending', 1, 0, NULL, ?, ?, ?)`);
  const hash = await digest(newToken());
  const iso = new Date(time.now()).toISOString();
  for (let index = 0; index < 1000; index++) {
    insert.run(`bounded-${index}`, `auto~${String(index).padStart(43, "0")}`, `BOUND-${index}`, hash, iso, iso, time.seconds() + 86400);
  }
  assert.equal((await fx.submit("LOCAL-GLOBAL-LIMIT", newToken())).status, 429);
  assert.equal(fx.db.row("SELECT COUNT(*) AS n FROM device_claims").n, 1000);
  time.advance(86400 * 1000);
  assert.equal((await expireDeviceClaims(fx.env)).expired, 200);
  assert.equal(fx.db.row("SELECT COUNT(*) AS n FROM device_claims WHERE state = 'expired'").n, 200);
  assert.equal((await fx.submit("LOCAL-GLOBAL-LIMIT", newToken())).status, 202, "expired pending rows do not consume live capacity");
  for (let index = 0; index < 12; index++) {
    const result = await fx.submit("LOCAL-RETAINED-LIMIT", newToken());
    assert.equal(result.status, 202);
    fx.db.sqlite.prepare("UPDATE device_claims SET state = 'rejected' WHERE id = ?").run(result.data.claim_id);
  }
  assert.equal((await fx.submit("LOCAL-RETAINED-LIMIT", newToken())).status, 429, "terminal rows cannot grow forever under token churn");
  await fx.login();
  const denied = fx.db.row("SELECT * FROM device_claims WHERE identity_value = 'LOCAL-RETAINED-LIMIT' LIMIT 1");
  assert.equal((await fx.decision(denied, "reopen")).status, 200, "an existing denial may explicitly reopen even at the retained cap");
  const page = await fx.request("/api/v1/admin/device-claims?limit=2", { admin: true });
  assert.equal(page.data.items.length, 2);
  assert.ok(page.data.cursor);
  const next = await fx.request(`/api/v1/admin/device-claims?limit=2&cursor=${page.data.cursor}`, { admin: true });
  assert.ok(next.data.items.every((item) => !page.data.items.some((previous) => previous.id === item.id)));
});

test("rebind claims cannot bypass disable, revoked tokens or a later credential version", async (t) => {
  const fx = await claimFixture(t);
  await fx.login();
  const identity = { identity_type: "sn", identity_value: "LOCAL-REBIND-CAS" };
  const id = `auto~${await digest(`sn:${identity.identity_value}`)}`;
  const old = newToken();
  await fx.store.registerDevice(id, identity, await digest(old));
  await fx.store.updateDeviceRecord(id, { name: "preserved name" });
  await fx.store.rebindDeviceRecord(id);
  assert.equal((await fx.submit(identity.identity_value, old)).status, 409);
  const token = newToken();
  const first = await fx.submit(identity.identity_value, token);
  const claim = fx.saved(first.data.claim_id);
  assert.equal(claim.purpose, "rebind");
  assert.equal(claim.expected_deleted, 0);
  await fx.store.updateDeviceRecord(id, { enabled: false });
  assert.equal((await fx.submit(identity.identity_value, token)).status, 403);
  assert.equal((await fx.decision(claim, "approve")).status, 409);
  assert.equal((await fx.store.getDeviceRecord(id)).hash, null);
  await fx.store.updateDeviceRecord(id, { enabled: true });
  const record = await fx.store.getDeviceRecord(id);
  const provisioned = await digest(newToken());
  await fx.store.provisionDeviceRecord(id, { expectedVersion: record.credentialVersion, hash: provisioned });
  assert.equal((await fx.decision(claim, "approve")).status, 409);
  assert.equal((await fx.store.getDeviceRecord(id)).hash, provisioned);
  assert.equal((await fx.store.getDeviceRecord(id)).device.name, "preserved name");
});

test("deleted automatic devices require a distinct restore claim; approval preserves history, invalidations and newer sessions", async (t) => {
  const fx = await claimFixture(t);
  await fx.login();
  const identity = "LOCAL-DELETE-RESTORE";
  const token = newToken();
  const first = await fx.submit(identity, token);
  const initial = fx.saved(first.data.claim_id);
  await fx.decision(initial, "approve");
  const record = await fx.store.getDeviceRecord(initial.device_id);
  const session = newToken();
  await activateSmsSession(fx.env, initial.device_id, record.hash, session);
  const one = await queueSms(fx.env, { request_id: crypto.randomUUID(), device_id: initial.device_id, to: "10086", content: "one" });
  await nextSmsCommand(fx.env, initial.device_id, record.hash, session);
  const two = await queueSms(fx.env, { request_id: crypto.randomUUID(), device_id: initial.device_id, to: "10086", content: "two" });
  const event = { version: 1, device_id: initial.device_id, event_id: "old-incoming", type: "sms.received", data: { sender: "10086", content: "old history" } };
  assert.equal((await fx.request("/api/v1/events", { method: "POST", token, body: event })).status, 202);
  await fx.store.deleteDeviceRecord(initial.device_id);
  const tombstone = await fx.store.getDeviceRecord(initial.device_id);
  assert.equal(tombstone.deleted, true);
  assert.equal(tombstone.commandSession, null);
  assert.equal(fx.db.row("SELECT status FROM sms_commands WHERE id = ?", one.command.id).status, "unknown");
  assert.equal(fx.db.row("SELECT status FROM sms_commands WHERE id = ?", two.command.id).status, "cancelled");
  const history = fx.db.rows("SELECT * FROM sms_messages ORDER BY id");
  assert.equal((await fx.decision(initial, "approve")).status, 200, "idempotent historical success is not a restore");
  assert.equal((await fx.store.getDeviceRecord(initial.device_id)).deleted, true);
  const pending = await fx.submit(identity, token);
  assert.equal(pending.status, 202);
  const restore = fx.saved(pending.data.claim_id);
  assert.notEqual(restore.id, initial.id);
  assert.equal(restore.purpose, "restore");
  assert.equal(restore.expected_deleted, 1);
  assert.equal(restore.expected_credential_version, tombstone.credentialVersion);
  assert.equal((await fx.request("/api/v1/events", { method: "POST", token, body: event })).status, 403);
  assert.equal((await fx.decision(restore, "approve")).status, 200);
  const restored = await fx.store.getDeviceRecord(initial.device_id);
  assert.equal(restored.deleted, false);
  assert.equal(restored.hash, record.hash);
  assert.equal(restored.credentialVersion, tombstone.credentialVersion + 1);
  assert.equal(restored.commandSession, null);
  assert.deepEqual(fx.db.rows("SELECT * FROM sms_messages ORDER BY id"), history);
  const newSession = newToken();
  await activateSmsSession(fx.env, initial.device_id, restored.hash, newSession);
  assert.equal((await fx.decision(restore, "approve")).status, 200);
  assert.equal((await fx.store.getDeviceRecord(initial.device_id)).commandSession, newSession);
  assert.deepEqual(fx.db.rows("SELECT * FROM sms_messages ORDER BY id"), history);
});

test("failed claim admission and failed approval projections roll back without a credential, mirror or approved lifecycle", async (t) => {
  const fx = await claimFixture(t);
  const token = newToken();
  fx.db.failSql = (sql) => sql.includes("INSERT INTO device_claims");
  assert.equal((await fx.submit("LOCAL-CLAIM-ROLLBACK", token)).status, 503);
  assert.equal(fx.db.row("SELECT COUNT(*) AS n FROM device_claims").n, 0);
  fx.db.failSql = undefined;
  const first = await fx.submit("LOCAL-CLAIM-ROLLBACK", token);
  const claim = fx.saved(first.data.claim_id);
  await fx.login();
  fx.db.failSql = (sql, params) => sql.includes("INSERT INTO relay_records") && params[0] === keys.device(claim.device_id);
  assert.equal((await fx.decision(claim, "approve")).status, 503);
  assert.equal(fx.saved(claim.id).state, "pending");
  assert.equal(fx.saved(claim.id).approval_nonce, null);
  assert.equal(fx.db.row("SELECT COUNT(*) AS n FROM device_registry").n, 0);
  assert.equal(fx.db.row("SELECT COUNT(*) AS n FROM relay_records").n, 0);
  fx.db.failSql = undefined;
  fx.db.sqlite.exec("CREATE TRIGGER ignore_claim_install BEFORE INSERT ON device_registry BEGIN SELECT RAISE(IGNORE); END");
  assert.equal((await fx.decision(claim, "approve")).status, 503, "an unexpected registry no-op must roll back its approved claim");
  assert.equal(fx.saved(claim.id).state, "pending");
  assert.equal(fx.db.row("SELECT COUNT(*) AS n FROM device_registry").n, 0);
  fx.db.sqlite.exec("DROP TRIGGER ignore_claim_install");
  assert.equal((await fx.decision(claim, "approve")).status, 200);
  assert.ok(!JSON.stringify([fx.db.rows("SELECT * FROM device_claims"), fx.db.rows("SELECT * FROM device_registry"), fx.db.rows("SELECT * FROM relay_records")]).includes(token));
});
