import assert from "node:assert/strict";
import test from "node:test";
import { dataStore } from "../src/db.js";
import { refreshDevicePresence, runPresenceAlarm } from "../src/realtime.js";
import { DeviceSession } from "../src/device-session.js";
import { acceptIncoming } from "../src/ingest.js";
import { activateSmsSession, queueSms } from "../src/sms.js";
import { digest, newToken, sealConfig } from "../src/security.js";
import { keys } from "../src/store.js";
import { d1Fixture } from "./helpers/d1-sqlite.js";

async function fixture(t, overrides) {
  const { db, env } = d1Fixture(t, overrides);
  const store = dataStore(env);
  const identity = { identity_type: "sn", identity_value: "PRESENCE-LEASE-LOCAL" };
  const id = `auto~${await digest(`sn:${identity.identity_value}`)}`;
  const hash = await digest("presence-lease-local-test-token");
  await store.registerDevice(id, identity, hash);
  const sessionId = newToken();
  const activated = await activateSmsSession(env, id, hash, sessionId);
  const connectedAt = Date.now();
  const metadata = {
    id: sessionId, protocol_version: 2, device_id: id, hash, session_id: sessionId,
    credential_version: activated.credential_version, superseded: false, ready: true,
    event_ready: true, command_ready: true, heartbeat_seconds: 60,
    connected_at: new Date(connectedAt).toISOString(), lastHeartbeatAt: null,
    usable_slots: 14, quarantined_slots: 2,
  };
  await store.put(keys.latest(id), JSON.stringify({ last_seen: "2026-11-21T07:00:00.000Z",
    status: { rsrp_dbm: -81 }, connection: {
      id: sessionId, session_id: sessionId, state: "online", ready: true,
      event_ready: true, command_ready: true, heartbeat_seconds: 60,
      connected_at: metadata.connected_at, updated_at: metadata.connected_at,
      journal: { usable_slots: 14, quarantined_slots: 2 },
    } }));
  let lastAutoResponse = connectedAt;
  let alarmAt = null;
  let alarmWrites = 0;
  let closed = false;
  const messages = [];
  const socket = {
    readyState: 1,
    deserializeAttachment: () => metadata,
    serializeAttachment(value) { Object.assign(metadata, value); },
    send(value) { messages.push(JSON.parse(value)); },
    close() { closed = true; this.readyState = 3; },
  };
  const state = {
    storage: {
      async get(name) { return name === "presence-device-id" ? id : null; },
      async put() {},
      async getAlarm() { return alarmAt; },
      async setAlarm(value) { alarmAt = value; alarmWrites++; },
      async deleteAlarm() { alarmAt = null; },
    },
    blockConcurrencyWhile: (callback) => callback(),
    getWebSockets: () => closed ? [] : [socket],
    getWebSocketAutoResponseTimestamp: (candidate) => candidate === socket ? new Date(lastAutoResponse) : null,
    waitUntil() {},
  };
  return { db, env, store, id, sessionId, connectedAt, metadata, socket, state, messages,
    get alarmAt() { return alarmAt; }, get alarmWrites() { return alarmWrites; },
    set lastAutoResponse(value) { lastAutoResponse = value; }, get closed() { return closed; } };
}

async function barkDeliveryFixture(t) {
  const fx = await fixture(t, { APP_SECRET: "presence-bark-local-fixture-secret-only" });
  const channelId = "bark-local";
  const sealed = await sealConfig(fx.env, channelId, "bark", {
    baseUrl: "https://bark.example.test/", deviceKey: "presence-bark-local-device-key",
  });
  await fx.store.put(keys.channel(channelId), JSON.stringify({
    id: channelId, name: "本地 Bark", type: "bark", enabled: true, sealed_config: sealed,
  }));
  const ruleId = "sms-to-bark";
  await fx.store.put(keys.rule(ruleId), JSON.stringify({
    id: ruleId, enabled: true, priority: 0, device_ids: [fx.id], event_types: ["sms.received"],
    channel_ids: [channelId], sender_contains: "", content_contains: "",
  }));
  const event = { version: 1, device_id: fx.id, event_id: "local-bark-sms", type: "sms.received",
    data: { sender: "10086", content: "本地推送测试" } };
  const session = new DeviceSession(fx.state, fx.env);
  return {
    fx, event,
    report: () => session.webSocketMessage(fx.socket, JSON.stringify({ type: "event", recovered: false, event })),
    sent: () => fx.store.get(keys.sent(fx.id, event.event_id, channelId), "json"),
    pending: () => fx.store.get(keys.pending(fx.id, event.event_id), "json"),
  };
}

function mockBark(t, respond = () => Response.json({ code: 200 })) {
  return t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(new URL(url).href, "https://bark.example.test/push");
    return respond();
  }).mock;
}

test("WSS emits the SMS ACK promptly and keeps processing until Bark finishes", { timeout: 3000 }, async (t) => {
  const { fx, event, report, sent, pending } = await barkDeliveryFixture(t);
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  const bark = mockBark(t, () => {
    started.resolve();
    return response.promise;
  });
  let finished = false;
  const handling = report().then(() => { finished = true; });
  try {
    await Promise.race([started.promise, handling.then(() => { assert.fail("Handler completed before Bark started"); })]);
    assert.deepEqual(fx.messages, [{ type: "event_ack", ok: true, accepted: true, event_id: event.event_id }]);
    assert.equal(bark.callCount(), 1);
    assert.ok(await pending());
    assert.equal(await sent(), null);
    assert.equal(finished, false);
  } finally {
    response.resolve(Response.json({ code: 200 }));
    await handling;
  }
  assert.equal((await sent()).state, "sent");
  assert.equal(await pending(), null);
});

test("WSS close during event ACK does not leave an accepted SMS waiting for Cron", async (t) => {
  const { fx, report, sent, pending } = await barkDeliveryFixture(t);
  fx.socket.send = function () {
    this.close();
    throw new Error("Local connection closed while sending the ACK");
  };
  const bark = mockBark(t);
  await report();
  assert.equal(fx.closed, true);
  assert.equal(bark.callCount(), 1);
  assert.equal((await sent()).state, "sent");
  assert.equal(await pending(), null);
});

test("WSS replays immediately resume pending delivery and share the D1 send lease", async (t) => {
  const { fx, event, report, sent, pending } = await barkDeliveryFixture(t);
  const { device } = await fx.store.getDeviceRecord(fx.id);
  const firstAttempt = await acceptIncoming(fx.env, event, device);
  assert.equal(firstAttempt.dispatch, true);
  assert.ok(await pending());
  assert.equal(await sent(), null);
  const bark = mockBark(t);
  await Promise.all([report(), report()]);
  assert.equal((await sent()).attempts, 1);
  assert.equal(await pending(), null);
  await report();
  assert.equal(bark.callCount(), 1);
});

test("normal WSS close preserves the last valid client version reported in that session", async (t) => {
  const fx = await fixture(t);
  const session = new DeviceSession(fx.state, fx.env);
  const ready = (client_version) => session.webSocketMessage(fx.socket, JSON.stringify({
    type: "ready", session_id: fx.sessionId, capabilities: ["event.report"],
    journal: { usable_slots: 0, quarantined_slots: 0 }, client_version,
  }));
  const connection = async () => (await fx.store.get(keys.latest(fx.id), "json")).connection;

  await ready("1.1.5 invalid");
  assert.equal((await connection()).client_version, undefined);
  const version = `1.1.5-${"a".repeat(100)}`;
  await ready(version);
  assert.equal((await connection()).client_version, version);
  await ready();
  await ready(`1.1.5-${"b".repeat(128)}`);
  assert.equal((await connection()).client_version, version);
  assert.deepEqual(fx.messages, []);

  fx.socket.close();
  await session.webSocketClose(fx.socket);
  const offline = await connection();
  assert.equal(offline.state, "offline");
  assert.equal(offline.client_version, version);
});

test("fresh auto-answered heartbeat keeps WSS online; silence expires it without a close callback", async (t) => {
  const fx = await fixture(t);
  fx.lastAutoResponse = fx.connectedAt + 100_000;
  await runPresenceAlarm(fx.state, fx.env, fx.connectedAt + 120_000);
  let latest = await fx.store.get(keys.latest(fx.id), "json");
  assert.equal(latest.connection.state, "online");
  assert.equal(latest.connection.command_ready, true);
  assert.ok(fx.alarmAt);

  fx.lastAutoResponse = fx.connectedAt;
  await runPresenceAlarm(fx.state, fx.env, fx.connectedAt + 120_000);
  latest = await fx.store.get(keys.latest(fx.id), "json");
  assert.equal(latest.connection.state, "offline");
  assert.equal(latest.connection.ready, false);
  assert.equal(latest.connection.event_ready, false);
  assert.equal(latest.connection.command_ready, false);
  assert.equal(latest.last_seen, "2026-11-21T07:00:00.000Z");
  assert.equal(latest.status.rsrp_dbm, -81);
  assert.equal((await fx.store.getDeviceRecord(fx.id)).commandSession, fx.sessionId);
  assert.equal(fx.closed, true);
  assert.equal(fx.alarmAt, null);
  await fx.store.updateLatestStatus(fx.id, { received_at: "2026-11-21T07:00:02.000Z", type: "device.test.late", status: { temperature: 22 } });
  const afterEvent = await fx.store.get(keys.latest(fx.id), "json");
  assert.equal(afterEvent.connection.state, "offline");
  assert.equal(afterEvent.status.temperature, 22);
});

test("expired projection is durably repaired when its DO no longer has a socket", async (t) => {
  const fx = await fixture(t);
  const state = { ...fx.state, getWebSockets: () => [] };
  await runPresenceAlarm(state, fx.env, fx.connectedAt + 120_000);
  const latest = await fx.store.get(keys.latest(fx.id), "json");
  assert.equal(latest.connection.state, "offline");
  assert.equal(latest.status.rsrp_dbm, -81);
  assert.equal(fx.alarmAt, null);
});

test("device-list presence check updates the returned badge and fails closed when the DO is unavailable", async () => {
  const online = { id: "online-local", connection: { id: "old-session", session_id: "old-session", state: "online", ready: true } };
  const offline = { id: "offline-local", connection: { id: "offline-session", session_id: "offline-session", state: "offline" } };
  const checked = [];
  const env = { DEVICE_SESSION: {
    idFromName: (id) => id,
    get: (id) => ({ async fetch(_url, init) {
      const request = JSON.parse(init.body);
      assert.equal(request.action, "presence");
      assert.equal(request.device_id, id);
      checked.push(id);
      return Response.json({ ok: true, connection: { ...online.connection, state: "offline", ready: false } });
    } }),
  } };
  const result = await refreshDevicePresence(env, [online, offline]);
  assert.deepEqual(checked, [online.id]);
  assert.equal(result[0].connection.state, "offline");
  assert.equal(online.connection.state, "online", "read-time refresh does not mutate the source snapshot");
  assert.equal(result[1], offline);

  env.DEVICE_SESSION.get = () => ({ async fetch() { throw new Error("local simulated DO unavailable"); } });
  const unavailable = await refreshDevicePresence(env, [online]);
  assert.equal(unavailable[0].connection.state, "unknown");
  assert.equal(unavailable[0].connection.command_ready, false);
});

test("presence reads preserve an armed alarm deadline", async (t) => {
  const fx = await fixture(t, { SMS_COMMAND_TTL_SECONDS: "60" });
  const instance = new DeviceSession(fx.state, fx.env);
  let now = fx.connectedAt;
  t.mock.method(Date, "now", () => now);
  const initialDeadline = now + 30_000;
  for (const elapsed of [0, 10_000, 20_000, 29_000]) {
    now = fx.connectedAt + elapsed;
    const response = await instance.fetch(new Request("https://session.internal/", {
      method: "POST", body: JSON.stringify({ action: "presence", device_id: fx.id }),
    }));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).connection.state, "online");
    assert.equal(fx.alarmAt, initialDeadline);
  }
  assert.equal(fx.alarmWrites, 1);
  await fx.state.storage.deleteAlarm();
  now = initialDeadline;
  await instance.alarm();
  assert.equal(fx.alarmAt, now + 30_000);
  assert.equal(fx.alarmWrites, 2);
});

test("alarm does no SMS claim work for an unready socket or an expired queue", async (t) => {
  const fx = await fixture(t, { SMS_COMMAND_TTL_SECONDS: "60" });
  const queued = await queueSms(fx.env, { request_id: crypto.randomUUID(), device_id: fx.id, to: "10086", content: "本地测试短信" });
  let probes = 0;
  let batches = 0;
  fx.db.failSql = (sql) => {
    if (sql.trimStart().startsWith("SELECT 1 FROM sms_commands WHERE device_id")) probes++;
    return false;
  };
  fx.db.beforeBatch = () => { batches++; };

  fx.metadata.command_ready = false;
  await runPresenceAlarm(fx.state, fx.env, fx.connectedAt);
  assert.equal(probes, 0);
  fx.metadata.command_ready = true;
  await runPresenceAlarm(fx.state, fx.env, queued.command.expires_at * 1000);
  assert.equal(probes, 1);
  assert.equal(batches, 0);
  assert.equal(fx.db.row("SELECT status FROM sms_commands WHERE id = ?", queued.command.id).status, "queued");
});

test("alarm advances fresh work after an in-flight command expires as unknown", async (t) => {
  const fx = await fixture(t, { DEVICE_SESSION: {}, SMS_COMMAND_TTL_SECONDS: "60" });
  let now = fx.connectedAt;
  t.mock.method(Date, "now", () => now);
  const enqueue = (content) => queueSms(fx.env, { request_id: crypto.randomUUID(), device_id: fx.id, to: "10086", content });
  const first = await enqueue("首条本地测试短信");
  await runPresenceAlarm(fx.state, fx.env);
  now += 30_000;
  const second = await enqueue("第二条本地测试短信");
  await runPresenceAlarm(fx.state, fx.env);
  assert.deepEqual(fx.messages.map(({ command }) => command.id), [first.command.id]);

  now = first.command.expires_at * 1000;
  await runPresenceAlarm(fx.state, fx.env);
  assert.deepEqual(fx.messages.map(({ command }) => command.id), [first.command.id, second.command.id]);
  assert.equal(fx.db.row("SELECT status FROM sms_commands WHERE id = ?", first.command.id).status, "unknown");
  assert.equal(fx.db.row("SELECT send_status FROM sms_messages WHERE id = ?", first.item.id).send_status, "unknown");
  assert.equal(fx.db.row("SELECT status FROM sms_commands WHERE id = ?", second.command.id).status, "dispatched");
});

test("a fresh claim that expires during the final ownership read is never sent", async (t) => {
  const fx = await fixture(t, { DEVICE_SESSION: {}, SMS_COMMAND_TTL_SECONDS: "60" });
  let now = fx.connectedAt;
  t.mock.method(Date, "now", () => now);
  const queued = await queueSms(fx.env, { request_id: crypto.randomUUID(), device_id: fx.id, to: "10086", content: "过期的本地测试短信" });
  fx.db.failSql = (sql) => {
    if (sql.includes("FROM device_registry WHERE id = ?") && fx.db.row("SELECT status FROM sms_commands WHERE id = ?", queued.command.id).status === "dispatched") {
      now = queued.command.expires_at * 1000;
    }
    return false;
  };
  await runPresenceAlarm(fx.state, fx.env);
  assert.equal(now, queued.command.expires_at * 1000);
  assert.deepEqual(fx.messages, []);
  assert.equal(fx.db.row("SELECT status FROM sms_commands WHERE id = ?", queued.command.id).status, "dispatched");
});

test("SQLite DO alarm keeps a live heartbeat session without SMS work", async (t) => {
  const fx = await fixture(t);
  const sessions = new Map([["presence-device-id", fx.id]]);
  const state = {
    id: { toString: () => "presence-test-object" },
    storage: {
      async get(key) { return sessions.get(key) ?? null; },
      async put(key, value) { sessions.set(key, value); },
      async setAlarm() {},
      async deleteAlarm() {},
    },
    blockConcurrencyWhile: (callback) => callback(),
    getWebSockets: () => [fx.socket],
    getWebSocketAutoResponseTimestamp: () => new Date(fx.connectedAt),
  };
  const instance = new DeviceSession(state, fx.env);
  let now = fx.connectedAt;
  t.mock.method(Date, "now", () => now);
  await fx.store.updateLatestStatus(fx.id, { received_at: "2026-11-21T07:00:01.000Z", type: "device.test", status: { temperature: 22 } });
  await instance.alarm();
  let latest = await fx.store.get(keys.latest(fx.id), "json");
  assert.equal(latest.connection.state, "online");
  assert.equal(latest.status.temperature, 22);
  assert.equal((await fx.store.getDeviceRecord(fx.id)).commandSession, fx.sessionId);

  state.getWebSocketAutoResponseTimestamp = () => new Date(fx.connectedAt - 600_000);
  now = fx.connectedAt + 120_000;
  await instance.alarm();
  latest = await fx.store.get(keys.latest(fx.id), "json");
  assert.equal(latest.connection.state, "offline");
  assert.equal(latest.connection.command_ready, false);
  assert.equal(latest.status.temperature, 22);
  assert.equal((await fx.store.getDeviceRecord(fx.id)).commandSession, fx.sessionId);
  assert.equal(fx.metadata.superseded, true);
});

test("failed offline projection is retried by the next presence alarm", async (t) => {
  const fx = await fixture(t);
  fx.lastAutoResponse = fx.connectedAt;
  fx.db.failSql = (sql) => sql.includes("UPDATE relay_records SET value = json_set(value, '$.connection'");
  await assert.rejects(runPresenceAlarm(fx.state, fx.env, fx.connectedAt + 120_000), /simulated D1/);
  assert.ok(fx.alarmAt);
  assert.equal((await fx.store.get(keys.latest(fx.id), "json")).connection.state, "online");
  assert.equal(fx.metadata.superseded, false);
  fx.db.failSql = undefined;
  await runPresenceAlarm(fx.state, fx.env, fx.connectedAt + 120_000);
  assert.equal((await fx.store.get(keys.latest(fx.id), "json")).connection.state, "offline");
});
