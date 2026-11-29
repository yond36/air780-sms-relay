import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.js";
import { dataStore } from "../src/db.js";
import { normalizeJob, runScheduledJobs, SCHEDULE_CRON } from "../src/scheduler.js";
import { digest, newToken } from "../src/security.js";
import { activateSmsSession, nextSmsCommand, recordSmsResult } from "../src/sms.js";
import { keys, putJson } from "../src/store.js";
import { clock, d1Fixture } from "./helpers/d1-sqlite.js";

const TICK = Date.parse("2026-11-21T01:15:00Z");
const schedule = { mode: "daily", time: "09:15", time_zone: "Asia/Shanghai" };
const offlineInterval = { mode: "offline_interval" };
const MINUTE = 60_000;
const channel = { id: "local-channel", name: "本地记录渠道", enabled: true };

function job(id, kind = "message", fields = {}) {
  return { id, name: `任务 ${id}`, enabled: true, kind, schedule, device_ids: [], channel_ids: [channel.id],
    offline_minutes: 60, title: "任务内 {{JOB_NAME}}", body: "正文 {{RECEIVE_TIME}}",
    created_at: "2026-11-20T00:00:00.000Z", updated_at: "2026-11-20T00:00:00.000Z", ...fields };
}

async function fixture(t, { seedChannel = true, ...overrides } = {}) {
  const time = clock(t, new Date(TICK).toISOString());
  const fx = d1Fixture(t, {
    ADMIN_PASSWORD: "local-scheduler-test", APP_SECRET: "local-scheduler-test-secret-at-least-32-characters", ...overrides,
  });
  const store = dataStore(fx.env);
  if (seedChannel) await putJson(store, keys.channel(channel.id), channel);
  return { ...fx, store, time };
}

async function loginAdmin(env) {
  const origin = "https://scheduler-test.example";
  let cookie;
  async function request(path, { method = "GET", body } = {}) {
    const response = await worker.fetch(new Request(`${origin}/api/v1/admin${path}`, {
      method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env, { waitUntil() {} });
    return { response, data: await response.json() };
  }
  const login = await request("/login", { method: "POST", body: { password: env.ADMIN_PASSWORD } });
  assert.equal(login.response.status, 200);
  cookie = login.response.headers.get("Set-Cookie").split(";")[0];
  return request;
}

async function saveJobs(fx, jobs) {
  for (const item of jobs) await putJson(fx.store, keys.job(item.id), item);
}

function messageFor(results, id) {
  const event = results.find(({ item }) => item.data.job_id === id)?.item;
  assert.ok(event, `missing scheduled event for ${id}`);
  assert.equal(event.routes.length, 1);
  return event.routes[0].message;
}

test("job template modes validate and preserve the implicit format of existing API inputs", () => {
  const input = job("normalize");
  assert.equal(normalizeJob(input).template_mode, "inline");
  assert.equal(normalizeJob({ ...input, template_id: "shared" }).template_mode, "custom");
  for (const template_mode of ["event", "inline"]) {
    assert.equal(normalizeJob({ ...input, template_mode }).template_mode, template_mode);
    assert.throws(() => normalizeJob({ ...input, template_mode, template_id: "shared" }), /仅共用自定义模板/);
    assert.throws(() => normalizeJob({ ...input, template_mode, body: " " }), /正文/);
  }
  assert.equal(normalizeJob({ ...input, template_mode: "custom", template_id: "shared", body: "" }).template_mode, "custom");
  assert.throws(() => normalizeJob({ ...input, template_mode: "custom" }), /请选择自定义模板/);
  for (const template_mode of ["unknown", "", 1, false]) {
    assert.throws(() => normalizeJob({ ...input, template_mode }), /模板模式/);
  }
});

test("five-minute checks only apply to offline reminders and default to a five-minute threshold", () => {
  const input = job("fast", "offline", { schedule: offlineInterval, offline_minutes: undefined });
  const normalized = normalizeJob(input);
  assert.deepEqual(normalized.schedule, offlineInterval);
  assert.equal(normalized.offline_minutes, 5);
  assert.equal(normalizeJob({ ...input, offline_minutes: 30 }).offline_minutes, 30);
  assert.equal(normalizeJob({ ...input, schedule }).offline_minutes, 780);
  for (const kind of ["message", "status"]) {
    assert.throws(() => normalizeJob({ ...input, kind }), /仅设备离线提醒支持/);
  }
});

test("minute checks use confirmed WSS downtime, device selection and the configured channel", async (t) => {
  const fx = await fixture(t);
  const recentlyOffline = new Date(TICK - 2 * MINUTE).toISOString();
  const earlierOffline = new Date(TICK - 30 * MINUTE).toISOString();
  for (const [id, enabled, connection] of [
    ["selected", true, { state: "offline", session_id: "first-session", updated_at: recentlyOffline }],
    ["quiet-online", true, { state: "online", session_id: "online-session", updated_at: earlierOffline }],
    ["unconfirmed", true, undefined],
    ["disabled", false, { state: "offline", session_id: "disabled-session", updated_at: earlierOffline }],
    ["other-device", true, { state: "offline", session_id: "other-session", updated_at: earlierOffline }],
  ]) {
    await putJson(fx.store, keys.device(id), { id, name: `设备 ${id}`, enabled, created_at: earlierOffline });
    await putJson(fx.store, keys.latest(id), { last_seen: earlierOffline, connection });
  }
  await putJson(fx.store, keys.channel("unselected"), { ...channel, id: "unselected" });
  const watch = { schedule: offlineInterval, offline_minutes: 5, template_mode: "event",
    device_ids: ["selected", "quiet-online", "unconfirmed", "disabled"] };
  await saveJobs(fx, [job("watch", "offline", watch), job("paused", "offline", { ...watch, enabled: false })]);
  await putJson(fx.store, keys.eventTemplate("schedule.offline"), { title: "离线 {{JOB_NAME}}", body: "{{CONTENT}}" });
  assert.deepEqual(await runScheduledJobs(fx.env, TICK, TICK), []);

  fx.time.advance(5 * MINUTE);
  const results = await runScheduledJobs(fx.env, fx.time.now(), fx.time.now());
  assert.equal(results.length, 1);
  const [{ item, created, dispatch }] = results;
  assert.equal(created, true);
  assert.equal(dispatch, true);
  assert.equal(item.type, "schedule.offline");
  assert.equal(item.occurred_at, new Date(fx.time.now()).toISOString());
  assert.equal(item.data.job_id, "watch");
  assert.deepEqual(item.routes.map(({ channel_id }) => channel_id), [channel.id]);
  assert.deepEqual(messageFor(results, "watch"), {
    title: "离线 任务 watch", body: `设备 selected · WSS 离线时间 ${recentlyOffline}`,
  });
});

test("a WSS outage queues once across concurrent checks and expiry, and a new session can alert again", async (t) => {
  const fx = await fixture(t);
  const id = "watched-device";
  const firstOutage = new Date(TICK - 5 * MINUTE).toISOString();
  await putJson(fx.store, keys.device(id), { id, name: "被监控设备", enabled: true, created_at: firstOutage });
  const project = (state, session_id, updated_at = new Date(fx.time.now()).toISOString()) =>
    putJson(fx.store, keys.latest(id), { connection: { state, session_id, updated_at } });
  await project("offline", "first-session", firstOutage);
  await saveJobs(fx, [job("watch", "offline", { schedule: offlineInterval, offline_minutes: 5 })]);
  const check = () => runScheduledJobs(fx.env, fx.time.now(), fx.time.now());

  const concurrent = (await Promise.all([check(), check()])).flat();
  const created = concurrent.filter((result) => result.created);
  assert.equal(created.length, 1);
  assert.equal(concurrent.filter((result) => result.dispatch).length, 1);
  const first = created[0].item;
  assert.ok(concurrent.every(({ item }) => item.event_id === first.event_id));
  fx.time.advance(5 * MINUTE);
  assert.deepEqual(await check(), []);

  const pending = keys.pending(first.device_id, first.event_id);
  await fx.store.delete(pending);
  const [repaired] = await check();
  assert.equal(repaired.created, false);
  assert.equal(repaired.dispatch, true);
  assert.deepEqual(repaired.item.routes, first.routes);
  assert.ok(await fx.store.get(pending, "json"));

  await putJson(fx.store, keys.delivery(first.device_id, first.event_id, channel.id), { state: "retry" }, first.expires_at);
  await putJson(fx.store, keys.sent(first.device_id, first.event_id, channel.id), { state: "sent" }, first.expires_at);
  await fx.store.delete(pending);
  assert.deepEqual(await check(), []);
  assert.equal(fx.db.row("SELECT COUNT(*) AS n FROM relay_records WHERE key GLOB 'timeline:*'").n, 0);

  fx.time.advance(91 * 86400_000);
  await fx.store.cleanup();
  assert.deepEqual(await check(), []);
  assert.equal(await fx.store.get(keys.event(first.device_id, first.event_id), "json"), null);

  await project("online", "second-session");
  assert.deepEqual(await check(), []);
  await project("offline", "second-session");
  assert.deepEqual(await check(), []);
  fx.time.advance(5 * MINUTE);
  const [newOutage] = await check();
  assert.equal(newOutage.created, true);
  assert.equal(newOutage.dispatch, true);
  assert.notEqual(newOutage.item.event_id, first.event_id);
});

test("existing offline reminders leave room for new notices under the D1 invocation limit", async (t) => {
  const fx = await fixture(t);
  const down = new Date(TICK - 30 * MINUTE).toISOString();
  await saveJobs(fx, [job("watch", "offline", { schedule: offlineInterval, offline_minutes: 5 })]);
  async function addOfflineDevice(id) {
    await putJson(fx.store, keys.device(id), { id, name: id, enabled: true, created_at: down });
    await putJson(fx.store, keys.latest(id), { connection: { state: "offline", session_id: `session-${id}`, updated_at: down } });
  }
  for (let i = 0; i < 20; i++) await addOfflineDevice(`existing-${i}`);
  const check = () => runScheduledJobs(fx.env, fx.time.now(), fx.time.now());
  assert.equal((await check()).filter(({ created }) => created).length, 20);

  const enqueue = fx.db.enqueue.bind(fx.db);
  let queries = 0;
  t.mock.method(fx.db, "enqueue", (action) => {
    if (++queries > 50) return Promise.reject(new Error("simulated D1 per-invocation query limit"));
    return enqueue(action);
  });
  fx.time.advance(5 * MINUTE);
  assert.deepEqual(await check(), []);
  assert.ok(queries <= 8, `unexpected ${queries} queries without any new work`);

  await addOfflineDevice("new-device");
  queries = 0;
  fx.time.advance(5 * MINUTE);
  const [newNotice, ...duplicates] = await check();
  assert.deepEqual(duplicates, []);
  assert.equal(newNotice.created, true);
  assert.equal(newNotice.dispatch, true);
  assert.match(newNotice.item.data.content, /^new-device /);
  assert.ok(queries < 50);
});

test("all three scheduled event types use their independently edited default formats", async (t) => {
  const fx = await fixture(t);
  const device = { id: "offline-device", name: "测试设备 {{SMS}}", enabled: true, created_at: "2026-11-20T00:00:00.000Z" };
  await putJson(fx.store, keys.device(device.id), device);
  await putJson(fx.store, keys.latest(device.id), { last_seen: device.created_at, status: { rsrp_dbm: -89 } });
  const jobs = ["message", "status", "offline"].map((kind) => job(kind, kind, { template_mode: "event", body: "提醒 {{JOB_NAME}} 于 {{RECEIVE_TIME}}" }));
  await saveJobs(fx, jobs);
  for (const { kind } of jobs) {
    await putJson(fx.store, keys.eventTemplate(`schedule.${kind}`), { title: `默认 ${kind} {{JOB_NAME}}`, body: `${kind}内容：\n{{CONTENT}}` });
  }
  const results = await runScheduledJobs(fx.env, TICK, TICK);
  assert.equal(results.length, 3);
  assert.deepEqual(messageFor(results, "message"), {
    title: "默认 message 任务 message", body: "message内容：\n提醒 任务 message 于 2026-11-21T01:15:00.000Z",
  });
  const status = messageFor(results, "status");
  assert.equal(status.title, "默认 status 任务 status");
  assert.match(status.body, /status内容：/);
  assert.match(status.body, /信号 -89 dBm/);
  assert.match(status.body, /测试设备 \{\{SMS\}\}/);
  const offline = messageFor(results, "offline");
  assert.equal(offline.title, "默认 offline 任务 offline");
  assert.match(offline.body, /offline内容：\n测试设备 \{\{SMS\}\} · 最后上报/);
  for (const { item } of results) assert.doesNotMatch(item.routes[0].message.title, /任务内/);
});

test("custom and inline modes, including old stored jobs, do not change when event defaults change", async (t) => {
  const fx = await fixture(t);
  await putJson(fx.store, keys.template("shared"), { id: "shared", name: "共用格式", title: "共用 {{JOB_NAME}}", body: "共用正文 {{RECEIVE_TIME}}" });
  await putJson(fx.store, keys.eventTemplate("schedule.message"), { title: "不应使用", body: "不应使用" });
  await saveJobs(fx, [
    job("inline", "message", { template_mode: "inline" }),
    job("old-inline"),
    job("custom", "message", { template_mode: "custom", template_id: "shared", body: "" }),
    job("old-custom", "message", { template_id: "shared", body: "" }),
  ]);
  const results = await runScheduledJobs(fx.env, TICK, TICK);
  for (const id of ["inline", "old-inline"]) {
    assert.deepEqual(messageFor(results, id), { title: `任务内 任务 ${id}`, body: "正文 2026-11-21T01:15:00.000Z" });
  }
  for (const id of ["custom", "old-custom"]) {
    assert.deepEqual(messageFor(results, id), { title: `共用 任务 ${id}`, body: "共用正文 2026-11-21T01:15:00.000Z" });
  }
});

test("restoring a scheduled default affects only new events and not an existing event replay", async (t) => {
  const fx = await fixture(t);
  const item = job("snapshot", "message", { template_mode: "event", body: "通知 {{JOB_NAME}}" });
  await saveJobs(fx, [item]);
  await putJson(fx.store, keys.eventTemplate("schedule.message"), { title: "已保存格式", body: "已保存 {{CONTENT}}" });
  const first = await runScheduledJobs(fx.env, TICK, TICK);
  const saved = structuredClone(first[0].item.routes);
  assert.equal(first[0].created, true);
  await fx.store.delete(keys.eventTemplate("schedule.message"));
  const replay = await runScheduledJobs(fx.env, TICK + 5 * 60_000, TICK + 5 * 60_000);
  assert.equal(replay[0].created, false);
  assert.equal(replay[0].dispatch, false);
  assert.deepEqual(replay[0].item.routes, saved);
  const tomorrow = await runScheduledJobs(fx.env, TICK + 86400_000, TICK + 86400_000);
  assert.deepEqual(messageFor(tomorrow, item.id), { title: item.name, body: `通知 ${item.name}` });
});

test("admin job mode survives save and reload without silently switching existing jobs", async (t) => {
  const fx = await fixture(t);
  const request = await loginAdmin(fx.env);
  const existing = job("existing");
  await saveJobs(fx, [existing]);
  assert.equal((await request("/jobs/existing")).data.item.template_mode, undefined);
  const inline = await request("/jobs/existing", { method: "PUT", body: existing });
  assert.equal(inline.response.status, 200);
  assert.equal(inline.data.item.template_mode, "inline");
  const changed = await request("/jobs/existing", { method: "PUT", body: { ...inline.data.item, template_mode: "event" } });
  assert.equal(changed.response.status, 200, JSON.stringify(changed.data));
  assert.equal((await request("/jobs/existing")).data.item.template_mode, "event");
  const created = await request("/jobs", { method: "POST", body: { ...job("new"), template_mode: "event" } });
  assert.equal(created.response.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.item.template_mode, "event");

  const legacyOffline = job("calendar-offline", "offline", { offline_minutes: 25 });
  await saveJobs(fx, [legacyOffline]);
  assert.deepEqual((await request("/jobs/calendar-offline")).data.item.schedule, schedule);
  const updated = await request("/jobs/calendar-offline", { method: "PUT", body: { ...legacyOffline, schedule: offlineInterval } });
  assert.equal(updated.response.status, 200, JSON.stringify(updated.data));
  const reopened = (await request("/jobs/calendar-offline")).data.item;
  assert.deepEqual(reopened.schedule, offlineInterval);
  assert.equal(reopened.offline_minutes, 25);
  assert.deepEqual(reopened.channel_ids, legacyOffline.channel_ids);
});

const smsJob = {
  name: "定时短信本地测试", kind: "sms", enabled: true, device_id: "scheduled-sms-device",
  to: "+12025550123", content: " 本地短信 {{JOB_NAME}}\n", schedule,
};

async function smsFixture(t, overrides) {
  const fx = await fixture(t, { ...overrides, seedChannel: false });
  fx.time.set(TICK - 10 * MINUTE);
  const request = await loginAdmin(fx.env);
  const device = await request("/devices", {
    method: "POST", body: { id: smsJob.device_id, name: "定时短信本地设备" },
  });
  assert.equal(device.response.status, 201, JSON.stringify(device.data));
  return { ...fx, request, token: device.data.token };
}

async function createSmsJob(request) {
  const { response, data } = await request("/jobs", { method: "POST", body: smsJob });
  assert.equal(response.status, 201, JSON.stringify(data));
  return data.item;
}

function runCron({ env, time }, scheduledTime = time.now()) {
  return worker.scheduled({ cron: SCHEDULE_CRON, scheduledTime }, env);
}

function assertNoSms(db) {
  assert.deepEqual(db.rows("SELECT id FROM sms_commands"), [], "no SMS command should be created");
  assert.deepEqual(db.rows("SELECT id FROM sms_messages"), [], "no SMS history should be created");
}

test("admin can manage scheduled SMS without channels and rejects invalid targets and text", async (t) => {
  const { request, store, time, db } = await smsFixture(t);
  await putJson(store, keys.device("unbound"), { id: "unbound", name: "未绑定", enabled: true });
  const disabled = await request("/devices", { method: "POST", body: { id: "disabled", name: "已停用", enabled: false } });
  assert.equal(disabled.response.status, 201, JSON.stringify(disabled.data));

  for (const [changes, error] of [
    [{ device_id: undefined }, /设备标识/],
    [{ device_id: "bad device" }, /设备标识/],
    [{ device_id: "unregistered" }, /发送设备/],
    [{ device_id: "unbound" }, /发送设备/],
    [{ device_id: "disabled" }, /发送设备/],
    [{ to: undefined }, /收件号码/],
    [{ to: "12abc" }, /收件号码/],
    [{ content: undefined }, /短信正文/],
    [{ content: " \n" }, /短信正文/],
    [{ content: "字".repeat(501) }, /短信正文/],
    [{ content: "\ud83d\ude00" }, /非 BMP/],
    [{ schedule: offlineInterval }, /仅设备离线提醒支持/],
  ]) {
    const { response, data } = await request("/jobs", { method: "POST", body: { ...smsJob, ...changes } });
    assert.equal(response.status, 400, JSON.stringify({ changes, data }));
    assert.match(data.error, error);
  }

  const saved = await createSmsJob(request);
  for (const [field, value] of Object.entries(smsJob)) assert.deepEqual(saved[field], value, field);
  assert.equal(saved.channel_ids, undefined);
  assert.deepEqual((await request("/jobs")).data.items, [saved]);

  const path = `/jobs/${saved.id}`;
  time.advance(MINUTE);
  const changes = { to: "+12025550124", content: "已更新的本地短信", schedule: { ...schedule, time: "09:20" } };
  const updated = await request(path, { method: "PUT", body: { ...smsJob, ...changes } });
  assert.equal(updated.response.status, 200, JSON.stringify(updated.data));
  assert.deepEqual(updated.data.item, { ...saved, ...changes, updated_at: new Date(time.now()).toISOString() });
  const invalid = await request(path, { method: "PUT", body: { ...smsJob, device_id: "disabled" } });
  assert.equal(invalid.response.status, 400, JSON.stringify(invalid.data));
  assert.deepEqual((await request(path)).data.item, updated.data.item);
  assert.equal((await request(path, { method: "DELETE" })).response.status, 200);
  assert.equal((await request(path)).response.status, 404);
  assert.deepEqual((await request("/jobs")).data.items, []);
  assertNoSms(db);
});

test("concurrent main cron catch-up queues one offline SMS per local slot and repeats the next day", async (t) => {
  const fx = await smsFixture(t, { SMS_COMMAND_TTL_SECONDS: 120 });
  await createSmsJob(fx.request);
  const history = "/sms?direction=outgoing";

  fx.time.set(TICK - 5 * MINUTE);
  await runCron(fx);
  assertNoSms(fx.db);

  fx.time.set(TICK + 5 * MINUTE);
  await Promise.all([runCron(fx, TICK), runCron(fx), runCron(fx)]);
  const queued = await fx.request(history);
  assert.equal(queued.response.status, 200, JSON.stringify(queued.data));
  assert.equal(queued.data.items.length, 1);
  const [first] = queued.data.items;
  assert.equal(first.device_id, smsJob.device_id);
  assert.equal(first.direction, "outgoing");
  assert.equal(first.peer, smsJob.to);
  assert.equal(first.content, smsJob.content);
  assert.equal(first.send_status, "queued");
  assert.equal(first.command_expires_at, fx.time.seconds() + 120);
  assert.deepEqual(fx.db.rows("SELECT id FROM sms_commands"), [{ id: first.command_id }]);

  fx.time.set(TICK + 10 * MINUTE);
  await runCron(fx);
  const expired = { ...first, send_status: "expired" };
  assert.deepEqual((await fx.request(history)).data.items, [expired]);

  const tomorrow = TICK + 86_400_000;
  fx.time.set(tomorrow + 15 * MINUTE);
  await runCron(fx);
  const nextDayRequest = await loginAdmin(fx.env);
  const nextDay = await nextDayRequest(history);
  assert.equal(nextDay.data.items.length, 2);
  const [second, previous] = nextDay.data.items;
  assert.deepEqual(previous, expired);
  assert.equal(second.send_status, "queued");
  assert.notEqual(second.command_id, first.command_id);
  assert.deepEqual(fx.db.rows("SELECT id FROM sms_commands ORDER BY created_at"), [
    { id: first.command_id }, { id: second.command_id },
  ]);
});

test("scheduled SMS nudges the device and records its simulated result in SMS history", async (t) => {
  const nudges = [];
  const fx = await smsFixture(t, {
    DEVICE_SESSION: {
      idFromName: (id) => id,
      get: (id) => ({
        async fetch(_url, { method, body }) {
          nudges.push({ id, method, body: JSON.parse(body) });
          return Response.json({ ok: true, connected: false });
        },
      }),
    },
  });
  await createSmsJob(fx.request);
  fx.time.set(TICK);
  await runCron(fx);

  const { device_id } = smsJob;
  assert.deepEqual(nudges, [{ id: device_id, method: "POST", body: { action: "nudge", device_id } }]);
  const hash = await digest(fx.token);
  const sessionId = newToken();
  await activateSmsSession(fx.env, device_id, hash, sessionId);
  const command = await nextSmsCommand(fx.env, device_id, hash, sessionId);
  assert.ok(command);
  await recordSmsResult(fx.env, device_id, { command_id: command.id, status: "submitted" });
  const { data } = await fx.request("/sms?direction=outgoing");
  assert.equal(data.items.length, 1);
  assert.equal(data.items[0].command_id, command.id);
  assert.equal(data.items[0].send_status, "submitted");
});

test("main cron drops scheduled SMS when the actual time is more than 15 minutes after the slot", async (t) => {
  const fx = await smsFixture(t);
  await createSmsJob(fx.request);
  fx.time.set(TICK + 15 * MINUTE + 1);
  await runCron(fx, TICK);
  assertNoSms(fx.db);
});

for (const [action, changes] of [["edited", { content: "并发更新的正文" }], ["disabled", { enabled: false }]]) {
  test(`main cron skips a scheduled SMS job ${action} before insertion`, async (t) => {
    const fx = await smsFixture(t);
    const { id } = await createSmsJob(fx.request);
    const key = keys.job(id);
    const saved = await fx.store.get(key, "json");
    fx.time.set(TICK);
    let updated = 0;
    fx.db.beforeBatch = (statements) => {
      if (!statements.some(({ sql }) => sql.includes("INSERT INTO sms_commands"))) return;
      fx.db.beforeBatch = undefined;
      const value = { ...saved, ...changes, updated_at: new Date(fx.time.now()).toISOString() };
      updated = fx.db.sqlite.prepare("UPDATE relay_records SET value = ? WHERE key = ?").run(JSON.stringify(value), key).changes;
    };

    await runCron(fx);
    assert.equal(updated, 1, "the job update must land before the SMS insert batch");
    assertNoSms(fx.db);
  });
}
