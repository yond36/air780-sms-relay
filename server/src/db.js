import { deviceIdentifier, HttpError, identifier, isAutomaticDeviceId, isRecord, keys, text } from "./store.js";
import { cleanupExpiredHistory, eventReceipt } from "./retention.js";

const stores = new WeakMap();
const nowSeconds = () => Math.floor(Date.now() / 1000);
const changes = (result) => Number(result?.meta?.changes || 0);

// A sent marker takes precedence over a delivery result, as in deliveryStates.
// These queries share the same event and clock aliases so admission and removal agree.
const undeliveredRoutes = `
  SELECT 1 FROM json_each(event.value, '$.routes') AS route
  LEFT JOIN relay_records AS sent ON sent.key = 'sent:' || substr(event.key, length('events:') + 1) || ':' || json_extract(route.value, '$.channel_id')
    AND (sent.expires_at IS NULL OR sent.expires_at > clock.cutoff)
  LEFT JOIN relay_records AS delivery ON delivery.key = 'deliveries:' || substr(event.key, length('events:') + 1) || ':' || json_extract(route.value, '$.channel_id')
    AND (delivery.expires_at IS NULL OR delivery.expires_at > clock.cutoff)
  WHERE COALESCE(CASE WHEN sent.key IS NOT NULL THEN json_extract(sent.value, '$.state')
    ELSE json_extract(delivery.value, '$.state') END, 'pending') NOT IN ('sent', 'failed')
`;

export function dataStore(env) {
  if (env?.DATA) return env.DATA;
  const db = env?.DB;
  if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") {
    throw new HttpError(503, "Worker 尚未绑定 D1 数据库");
  }
  let store = stores.get(db);
  if (!store) {
    store = new D1Store(db);
    stores.set(db, store);
  }
  return store;
}

export function d1Session(env) {
  const store = dataStore(env);
  if (typeof store.session === "function") return store.session();
  const db = store.db || env.DB;
  if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") {
    throw new HttpError(503, "短信存储需要 D1 数据库");
  }
  return typeof db.withSession === "function" ? db.withSession("first-primary") : db;
}

export function encodeCursor(value) {
  const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, ...value }));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeCursor(cursor, kind) {
  if (typeof cursor !== "string" || cursor.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw new HttpError(400, "分页标识无效");
  }
  try {
    const bytes = Uint8Array.from(atob(cursor.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!isRecord(value) || value.v !== 1 || value.kind !== kind) throw new Error("cursor kind");
    return value;
  } catch {
    throw new HttpError(400, "分页标识无效");
  }
}

export function pageLimit(value, fallback = 30, maximum = 100) {
  const limit = value === undefined || value === null || value === "" ? fallback : Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > maximum) throw new HttpError(400, `每页数量须为 1–${maximum}`);
  return limit;
}

function expiry(value) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw new HttpError(400, "保留期限须为 Unix 秒");
  return value;
}

function prefixEnd(prefix) {
  const chars = Array.from(prefix);
  for (let index = chars.length - 1; index >= 0; index--) {
    const point = chars[index].codePointAt(0);
    if (point < 0x10ffff) return chars.slice(0, index).join("") + String.fromCodePoint(point + 1);
  }
  return null;
}

function deviceRecord(row) {
  if (!row) return null;
  return {
    device: JSON.parse(row.device_json),
    hash: row.token_hash || null,
    revokedHash: row.revoked_hash || null,
    deleted: row.deleted === 1,
    credentialVersion: row.credential_version,
    commandSession: row.command_session || null,
  };
}

function hashText(hash, nullable = false) {
  if (nullable && (hash === undefined || hash === null || hash === "")) return null;
  if (typeof hash !== "string" || hash.length === 0 || hash.length > 128) throw new HttpError(400, "设备凭据摘要无效");
  return hash;
}

function projection(session, id, guard) {
  const deviceKey = keys.device(id);
  const tokenKey = keys.deviceToken(id);
  const condition = guard ? ` AND (${guard.sql})` : "";
  const params = guard?.params || [];
  return [
    session.prepare(`
      INSERT INTO relay_records (key, value, expires_at)
      SELECT ?, CASE WHEN json_extract(device_json, '$.enrollment') = 'automatic'
        THEN json_set(device_json, '$.enrollment_pending', json(CASE WHEN token_hash IS NULL THEN 'true' ELSE 'false' END))
        ELSE device_json END, NULL
      FROM device_registry WHERE id = ? AND deleted = 0 ${condition}
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = NULL
    `).bind(deviceKey, id, ...params),
    session.prepare(`DELETE FROM relay_records WHERE key = ? AND EXISTS (SELECT 1 FROM device_registry WHERE id = ? AND deleted = 1) ${condition}`).bind(deviceKey, id, ...params),
    session.prepare(`
      INSERT INTO relay_records (key, value, expires_at)
      SELECT ?, json_object('hash', token_hash), NULL FROM device_registry
      WHERE id = ? AND deleted = 0 AND token_hash IS NOT NULL ${condition}
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = NULL
    `).bind(tokenKey, id, ...params),
    session.prepare(`DELETE FROM relay_records WHERE key = ? AND EXISTS (SELECT 1 FROM device_registry WHERE id = ? AND (deleted = 1 OR token_hash IS NULL)) ${condition}`).bind(tokenKey, id, ...params),
    session.prepare(`DELETE FROM relay_records WHERE key = ? AND EXISTS (SELECT 1 FROM device_registry WHERE id = ? AND deleted = 1) ${condition}`).bind(keys.latest(id), id, ...params),
  ];
}

// Changes to a credential or enabled state invalidate queued work in the same transaction.
// A command already handed to a device is unknown, never falsely reported as cancelled.
function invalidateCommands(session, id, now, guard) {
  const condition = guard ? ` AND (${guard.sql})` : "";
  const params = guard?.params || [];
  return [
    session.prepare(`
      UPDATE sms_commands SET
        status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE 'unknown' END,
        result_at = COALESCE(result_at, ?),
        error = '设备已停用、删除或凭据已变更'
      WHERE device_id = ? AND status IN ('queued', 'dispatched')
        AND NOT EXISTS (SELECT 1 FROM device_registry d WHERE d.id = sms_commands.device_id
          AND d.deleted = 0 AND d.enabled = 1 AND d.token_hash = sms_commands.credential_hash
          AND d.credential_version = sms_commands.credential_version) ${condition}
    `).bind(now, id, ...params),
    session.prepare(`
      UPDATE sms_messages SET send_status = (SELECT status FROM sms_commands WHERE id = sms_messages.command_id)
      WHERE send_status IN ('queued', 'dispatched') AND command_id IN
        (SELECT id FROM sms_commands WHERE device_id = ? AND status IN ('cancelled', 'unknown')) ${condition}
    `).bind(id, ...params),
  ];
}

export const DEVICE_CLAIM_TTL_SECONDS = 24 * 60 * 60;
const CLAIM_PENDING_LIMIT = 1000;
const CLAIM_DEVICE_PENDING_LIMIT = 3;
// Terminal denials are not erased by TTL: erasing them would silently reopen
// the same credentials. Bound unauthenticated storage growth as well as live work.
const CLAIM_RETAINED_LIMIT = 5000;
const CLAIM_DEVICE_RETAINED_LIMIT = 12;

export function pairingCode(value) {
  if (typeof value !== "string" || !/^\d{8}$/.test(value)) throw new HttpError(400, "配对码须为 8 位数字");
  return value;
}

function claimView(row, now = nowSeconds()) {
  if (!row) return null;
  return {
    id: row.id, device_id: row.device_id,
    identity_type: row.identity_type, identity_value: row.identity_value,
    pairing_code: row.pairing_code, purpose: row.purpose,
    state: row.state === "pending" && row.expires_at <= now ? "expired" : row.state,
    created_at: row.created_at, expires_at: row.expires_at, generation: row.generation,
    expected_credential_version: row.expected_credential_version, expected_deleted: row.expected_deleted,
    ...(row.decided_at ? { decided_at: row.decided_at } : {}),
    ...(row.approved_credential_version !== null ? { approved_credential_version: row.approved_credential_version } : {}),
  };
}

// Aliases c and d always refer to a claim/candidate and its authoritative row.
// Disabled devices are never claimable; an explicit rebind still rejects its
// revoked credential. A deleted device can only return through admin approval.
const claimableRegistrySql = `(d.id IS NULL OR d.deleted = 1 OR
  (d.deleted = 0 AND d.enabled = 1 AND d.token_hash IS NULL AND d.revoked_hash IS NOT c.token_hash
    AND json_extract(d.device_json, '$.enrollment') = 'automatic'))`;
const claimRegistryCasSql = `((c.expected_deleted IS NULL
    AND NOT EXISTS (SELECT 1 FROM device_registry WHERE id = c.device_id))
  OR EXISTS (SELECT 1 FROM device_registry d WHERE d.id = c.device_id
    AND d.credential_version = c.expected_credential_version AND d.deleted = c.expected_deleted
    AND ${claimableRegistrySql}))`;

function claimCapacitySql() {
  return `(SELECT COUNT(*) FROM device_claims p WHERE p.state = 'pending' AND p.expires_at > c.now_seconds AND p.id <> c.id) < ${CLAIM_PENDING_LIMIT}
    AND (SELECT COUNT(*) FROM device_claims p WHERE p.device_id = c.device_id AND p.state = 'pending'
      AND p.expires_at > c.now_seconds AND p.id <> c.id) < ${CLAIM_DEVICE_PENDING_LIMIT}
    AND (SELECT COUNT(*) FROM device_claims p WHERE p.state <> 'approved' AND p.id <> c.id) < ${CLAIM_RETAINED_LIMIT}
    AND (SELECT COUNT(*) FROM device_claims p WHERE p.device_id = c.device_id AND p.state <> 'approved' AND p.id <> c.id) < ${CLAIM_DEVICE_RETAINED_LIMIT}`;
}

export async function expireDeviceClaims(env, limit = 200) {
  limit = pageLimit(limit, 200, 200);
  const now = nowSeconds();
  const result = await d1Session(env).prepare(`
    UPDATE device_claims SET state = 'expired', decided_at = ?, updated_at = ?
    WHERE id IN (SELECT id FROM device_claims WHERE state = 'pending' AND expires_at <= ? ORDER BY expires_at, id LIMIT ?)
    RETURNING id
  `).bind(new Date(now * 1000).toISOString(), new Date(now * 1000).toISOString(), now, limit).all();
  return { expired: result.results.length };
}

export async function requestDeviceClaim(env, id, identity, hash, code) {
  if (!isAutomaticDeviceId(id)) throw new HttpError(400, "仅自动设备可以申请登记");
  if (!isRecord(identity) || !["imei", "sn"].includes(identity.identity_type)
    || typeof identity.identity_value !== "string" || identity.identity_value.length < 3 || identity.identity_value.length > 64) {
    throw new HttpError(400, "硬件标识无效");
  }
  if (typeof hash !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(hash)) throw new HttpError(400, "设备凭据摘要无效");
  pairingCode(code);
  const now = nowSeconds();
  const iso = new Date(now * 1000).toISOString();
  const session = d1Session(env);
  const results = await session.batch([
    session.prepare(`UPDATE device_claims SET state = 'expired', decided_at = ?, updated_at = ?
      WHERE device_id = ? AND state = 'pending' AND expires_at <= ?`).bind(iso, iso, id, now),
    session.prepare(`
      INSERT INTO device_claims (id, device_id, identity_type, identity_value, token_hash, pairing_code,
        purpose, state, generation, expected_credential_version, expected_deleted, created_at, updated_at, expires_at)
      SELECT c.id, c.device_id, c.identity_type, c.identity_value, c.token_hash, c.pairing_code,
        CASE WHEN d.id IS NULL THEN 'initial' WHEN d.deleted = 1 THEN 'restore' ELSE 'rebind' END,
        'pending', 1, COALESCE(d.credential_version, 0), d.deleted, c.created_at, c.created_at, c.expires_at
      FROM (SELECT ? AS id, ? AS device_id, ? AS identity_type, ? AS identity_value, ? AS token_hash,
        ? AS pairing_code, ? AS created_at, ? AS expires_at, ? AS now_seconds) c
      LEFT JOIN device_registry d ON d.id = c.device_id
      WHERE ${claimableRegistrySql} AND ${claimCapacitySql()}
      ON CONFLICT(device_id, token_hash, expected_credential_version, COALESCE(expected_deleted, -1)) DO NOTHING RETURNING id
    `).bind(crypto.randomUUID(), id, identity.identity_type, identity.identity_value, hash, code, iso, now + DEVICE_CLAIM_TTL_SECONDS, now),
    session.prepare(`SELECT * FROM device_claims WHERE device_id = ? AND token_hash = ?
      AND expected_credential_version = COALESCE((SELECT credential_version FROM device_registry WHERE id = ?), 0)
      AND expected_deleted IS (SELECT deleted FROM device_registry WHERE id = ?)`).bind(id, hash, id, id),
    session.prepare("SELECT * FROM device_registry WHERE id = ?").bind(id),
  ]);
  const record = deviceRecord(results[3].results[0]);
  // Recheck authority from this transaction, not the caller's pre-limiter read.
  if (record && !record.deleted) {
    if (!record.device.enabled) throw new HttpError(403, "设备已停用");
    if (record.hash === hash) return { record, created: false };
    if (record.hash || record.revokedHash === hash || record.device.enrollment !== "automatic") {
      throw new HttpError(409, "该硬件标识已绑定其他凭据，或该凭据已撤销");
    }
  }
  const claim = results[2].results[0];
  if (!claim) throw new HttpError(429, "待审批设备申请已达上限，请联系管理员处理后重试");
  if (claim.pairing_code !== code) throw new HttpError(409, "该凭据的配对码与已有申请不匹配");
  return { item: claimView(claim, now), created: results[1].results.length === 1 };
}

export async function listDeviceClaims(env, search = new URLSearchParams()) {
  const limit = pageLimit(search.get("limit"));
  const state = search.get("state") || "unapproved";
  if (!["unapproved", "pending", "rejected", "expired", "approved"].includes(state)) throw new HttpError(400, "申请状态无效");
  const now = nowSeconds();
  const effectiveState = "CASE WHEN state = 'pending' AND expires_at <= ? THEN 'expired' ELSE state END";
  const where = [state === "unapproved" ? "state <> 'approved'" : `(${effectiveState}) = ?`];
  const params = state === "unapproved" ? [] : [now, state];
  const cursor = search.get("cursor");
  if (cursor) {
    const value = decodeCursor(cursor, "device-claims");
    if (value.state !== state || typeof value.time !== "string" || typeof value.id !== "string") throw new HttpError(400, "分页标识与查询不匹配");
    where.push("(created_at < ? OR (created_at = ? AND id < ?))");
    params.push(value.time, value.time, value.id);
  }
  const result = await d1Session(env).prepare(`SELECT * FROM device_claims WHERE ${where.join(" AND ")}
    ORDER BY created_at DESC, id DESC LIMIT ?`).bind(...params, limit + 1).all();
  const rows = result.results.slice(0, limit);
  return {
    items: rows.map((row) => claimView(row, now)),
    cursor: result.results.length <= limit ? null : encodeCursor({ kind: "device-claims", state, time: rows.at(-1).created_at, id: rows.at(-1).id }),
  };
}

export async function decideDeviceClaim(env, id, action, input) {
  identifier(id, "申请标识");
  if (!isRecord(input) || !Number.isSafeInteger(input.generation) || input.generation < 1 || input.generation >= Number.MAX_SAFE_INTEGER) {
    throw new HttpError(400, "请提供有效的申请版本");
  }
  const code = pairingCode(input.pairing_code);
  if (!["approve", "reject", "reopen"].includes(action)) throw new HttpError(404, "申请操作不存在");
  const now = nowSeconds();
  const iso = new Date(now * 1000).toISOString();
  const session = d1Session(env);
  const statements = [session.prepare(`UPDATE device_claims SET state = 'expired', decided_at = ?, updated_at = ?
    WHERE id = ? AND state = 'pending' AND expires_at <= ?`).bind(iso, iso, id, now)];
  if (action === "approve") {
    const nonce = crypto.randomUUID();
    statements.push(session.prepare(`
      UPDATE device_claims AS c SET state = 'approved', decided_at = ?, updated_at = ?, approval_nonce = ?,
        approved_credential_version = expected_credential_version + 1
      WHERE id = ? AND generation = ? AND pairing_code = ? AND state = 'pending' AND expires_at > ?
        AND ${claimRegistryCasSql} RETURNING id
    `).bind(iso, iso, nonce, id, input.generation, code, now));
    statements.push(session.prepare(`
      INSERT INTO device_registry (id, device_json, token_hash, revoked_hash, enabled, deleted, credential_version, command_session)
      SELECT c.device_id, CASE WHEN d.deleted = 0 THEN json_set(d.device_json, '$.enabled', json('true'), '$.updated_at', ?)
        ELSE json_object('id', c.device_id, 'name', '设备 ' || substr(c.identity_value, -4), 'enabled', json('true'),
          'enrollment', 'automatic', 'identity_type', c.identity_type, 'identity_value', c.identity_value, 'created_at', ?, 'updated_at', ?) END,
        c.token_hash, CASE WHEN d.revoked_hash IS NOT c.token_hash THEN d.revoked_hash ELSE NULL END,
        1, 0, c.approved_credential_version, NULL
      FROM device_claims c LEFT JOIN device_registry d ON d.id = c.device_id
      WHERE c.id = ? AND c.state = 'approved' AND c.approval_nonce = ? AND ${claimRegistryCasSql}
      ON CONFLICT(id) DO UPDATE SET device_json = excluded.device_json, token_hash = excluded.token_hash,
        revoked_hash = excluded.revoked_hash, enabled = 1, deleted = 0,
        credential_version = excluded.credential_version, command_session = NULL
      WHERE EXISTS (SELECT 1 FROM device_claims c WHERE c.id = ? AND c.approval_nonce = ?
        AND device_registry.credential_version = c.expected_credential_version AND device_registry.deleted = c.expected_deleted)
      RETURNING id
    `).bind(iso, iso, iso, id, nonce, id, nonce));
    const guard = {
      sql: `EXISTS (SELECT 1 FROM device_claims c JOIN device_registry d ON d.id = c.device_id
        WHERE c.id = ? AND c.approval_nonce = ? AND c.state = 'approved' AND d.enabled = 1 AND d.deleted = 0
          AND d.token_hash = c.token_hash AND d.credential_version = c.approved_credential_version AND d.command_session IS NULL)`,
      params: [id, nonce],
    };
    // The nonce makes every side effect specific to this transition, not merely
    // to an already-approved claim. Duplicate approvals cannot reset a session.
    const claim = await session.prepare("SELECT device_id FROM device_claims WHERE id = ?").bind(id).first();
    if (!claim) throw new HttpError(404, "申请不存在");
    statements.push(...projection(session, claim.device_id, guard), ...invalidateCommands(session, claim.device_id, iso, guard));
    // An unexpected no-op/trigger must roll back the entire batch, not leave an
    // approved claim without its registry. The table CHECK rejects this sentinel.
    statements.push(session.prepare(`UPDATE device_claims SET approved_credential_version = -1
      WHERE id = ? AND approval_nonce = ? AND NOT (${guard.sql})`).bind(id, nonce, ...guard.params));
  } else if (action === "reject") {
    statements.push(session.prepare(`UPDATE device_claims SET state = 'rejected', decided_at = ?, updated_at = ?
      WHERE id = ? AND generation = ? AND pairing_code = ? AND state = 'pending' AND expires_at > ? RETURNING id`)
      .bind(iso, iso, id, input.generation, code, now));
  } else {
    // Only an explicit reopen grants a new fixed window. Its token, code and
    // registry snapshot stay immutable; a changed registry needs a new claim.
    const capacity = claimCapacitySql().replaceAll("c.now_seconds", "?");
    statements.push(session.prepare(`
      UPDATE device_claims AS c SET state = 'pending', generation = generation + 1, decided_at = NULL, updated_at = ?, expires_at = ?
      WHERE id = ? AND generation = ? AND pairing_code = ? AND state IN ('rejected', 'expired')
        AND ${claimRegistryCasSql} AND ${capacity} RETURNING id
    `).bind(iso, now + DEVICE_CLAIM_TTL_SECONDS, id, input.generation, code, now, now));
  }
  statements.push(session.prepare("SELECT * FROM device_claims WHERE id = ?").bind(id));
  const results = await session.batch(statements);
  const row = results.at(-1).results[0];
  if (!row) throw new HttpError(404, "申请不存在");
  const changed = results[1].results.length === 1;
  if (row.pairing_code !== code || row.generation !== input.generation + (action === "reopen" && changed ? 1 : 0)) {
    throw new HttpError(409, "申请版本或配对码不匹配，请刷新后核对设备");
  }
  const item = claimView(row, now);
  if (action === "approve" && item.state === "approved" || action === "reject" && item.state === "rejected" || action === "reopen" && changed) {
    return { item, changed };
  }
  if (item.state === "expired" && action !== "reopen") throw new HttpError(410, "申请已过期，请由管理员明确重新开放");
  throw new HttpError(409, "申请状态、设备凭据版本或容量已变更，请刷新后重试");
}

export class D1Store {
  isD1 = true;

  constructor(db) {
    if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") throw new HttpError(503, "Worker 尚未绑定 D1 数据库");
    this.db = db;
  }

  // Sessions are per operation, not a long-lived read-replica session cached across requests.
  session() {
    return typeof this.db.withSession === "function" ? this.db.withSession("first-primary") : this.db;
  }

  async get(name, type) {
    const session = this.session();
    const now = nowSeconds();
    const decode = (value) => value === null || value === undefined ? null : type === "json" ? JSON.parse(value) : value;
    if (!Array.isArray(name)) {
      if (typeof name !== "string") throw new TypeError("Record key must be a string");
      const row = await session.prepare("SELECT value FROM relay_records WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)").bind(name, now).first();
      return decode(row?.value);
    }
    if (name.some((key) => typeof key !== "string")) throw new TypeError("Record keys must be strings");
    const values = new Map(name.map((key) => [key, null]));
    const names = [...values.keys()];
    // D1 accepts at most 100 parameters; keep room for the expiration parameter.
    for (let start = 0; start < names.length; start += 90) {
      const page = names.slice(start, start + 90);
      const result = await session.prepare(`SELECT key, value FROM relay_records WHERE key IN (${page.map(() => "?").join(",")}) AND (expires_at IS NULL OR expires_at > ?)`).bind(...page, now).all();
      for (const row of result.results) values.set(row.key, decode(row.value));
    }
    return values;
  }

  async put(key, value, { expiration } = {}) {
    if (typeof key !== "string" || typeof value !== "string") throw new TypeError("Record key and value must be strings");
    const expiresAt = expiry(expiration);
    if (key.startsWith("devices:") || key.startsWith("device-tokens:")) {
      return this.putDeviceMirror(key, value, expiresAt);
    }
    if (/^(timeline|pending|deliveries|sent|delivery-leases):/.test(key)) return this.putEventChild(key, value);
    await this.session().prepare(`
      INSERT INTO relay_records (key, value, expires_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at
    `).bind(key, value, expiresAt).run();
  }

  async putEventChild(key, value) {
    let item;
    try { item = JSON.parse(value); } catch { throw new HttpError(400, "事件子记录须为 JSON"); }
    const parts = key.split(":");
    const timeline = parts[0] === "timeline";
    const device = timeline ? parts[2] : parts[1];
    const event = timeline ? parts[3] : parts[2];
    deviceIdentifier(device);
    identifier(event, "事件标识");
    if ((timeline && parts.length !== 4) || (!timeline && parts.length !== (parts[0] === "pending" ? 3 : 4))) throw new HttpError(400, "事件子记录标识无效");
    const parent = keys.event(device, event);
    if (timeline && item.eventKey !== parent) throw new HttpError(400, "事件索引与父记录不匹配");
    // Never restore a child after cleanup, and never use a stale caller's TTL.
    // The parent check and write are a single authoritative SQL statement.
    await this.session().prepare(`
      INSERT INTO relay_records (key, value, expires_at)
      SELECT ?, ?, p.expires_at FROM relay_records p WHERE p.key = ?
        AND (p.expires_at IS NULL OR p.expires_at > ?)
        ${timeline && item.received_at ? "AND json_extract(p.value, '$.received_at') = ?" : ""}
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at
    `).bind(key, value, parent, nowSeconds(), ...(timeline && item.received_at ? [item.received_at] : [])).run();
  }

  async putDeviceMirror(key, value, expiresAt) {
    let input;
    try { input = JSON.parse(value); } catch { throw new HttpError(400, "设备记录须为 JSON"); }
    if (!isRecord(input)) throw new HttpError(400, "设备记录须为 JSON 对象");
    const token = key.startsWith("device-tokens:");
    const id = deviceIdentifier(key.slice(token ? "device-tokens:".length : "devices:".length));
    if (!token && input.id !== id) throw new HttpError(400, "设备记录标识不匹配");
    const session = this.session();
    const statements = [];
    if (!token && !isAutomaticDeviceId(id) && input.enrollment !== "automatic") {
      statements.push(session.prepare(`
        INSERT INTO device_registry (id, device_json, token_hash, revoked_hash, enabled, deleted, credential_version)
        SELECT ?, ?, (SELECT json_extract(value, '$.hash') FROM relay_records WHERE key = ? AND json_valid(value)),
          NULL, ?, 0, CASE WHEN EXISTS (SELECT 1 FROM relay_records WHERE key = ? AND json_valid(value) AND json_extract(value, '$.hash') IS NOT NULL) THEN 1 ELSE 0 END
        ON CONFLICT(id) DO UPDATE SET device_json = excluded.device_json, enabled = excluded.enabled,
          command_session = CASE WHEN excluded.enabled = 0 OR device_registry.deleted = 1 THEN NULL ELSE device_registry.command_session END,
          deleted = 0, credential_version = device_registry.credential_version + CASE WHEN device_registry.deleted = 1 THEN 1 ELSE 0 END
        WHERE COALESCE(json_extract(device_registry.device_json, '$.enrollment'), '') <> 'automatic'
      `).bind(id, value, keys.deviceToken(id), input.enabled === false ? 0 : 1, keys.deviceToken(id)));
    } else if (token && !isAutomaticDeviceId(id)) {
      const hash = hashText(input.hash, true);
      statements.push(session.prepare(`
        UPDATE device_registry SET
          revoked_hash = CASE WHEN token_hash IS NOT ? THEN COALESCE(token_hash, revoked_hash) ELSE revoked_hash END,
          credential_version = credential_version + CASE WHEN token_hash IS NOT ? THEN 1 ELSE 0 END,
          command_session = CASE WHEN token_hash IS NOT ? THEN NULL ELSE command_session END,
          token_hash = ?
        WHERE id = ? AND deleted = 0 AND COALESCE(json_extract(device_json, '$.enrollment'), '') <> 'automatic'
      `).bind(hash, hash, hash, hash, id));
    }
    // During a read-only legacy import, mirrors may arrive before their authority record.
    // Once authority exists, even an old automatic-device projection cannot overwrite it.
    statements.push(session.prepare(`
      INSERT INTO relay_records (key, value, expires_at)
      SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM device_registry WHERE id = ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at
    `).bind(key, value, expiresAt, id));
    statements.push(...projection(session, id), ...invalidateCommands(session, id, new Date().toISOString()));
    await session.batch(statements);
  }

  async delete(key) {
    if (typeof key !== "string") throw new TypeError("Record key must be a string");
    if (key.startsWith("devices:")) {
      const id = deviceIdentifier(key.slice("devices:".length));
      if (await this.getDeviceRecord(id)) {
        await this.deleteDeviceRecord(id);
        return;
      }
    } else if (key.startsWith("device-tokens:")) {
      const id = deviceIdentifier(key.slice("device-tokens:".length));
      const session = this.session();
      await session.batch([
        session.prepare(`
          UPDATE device_registry SET revoked_hash = COALESCE(token_hash, revoked_hash), token_hash = NULL,
            credential_version = credential_version + 1, command_session = NULL
          WHERE id = ? AND deleted = 0 AND token_hash IS NOT NULL
        `).bind(id),
        session.prepare("DELETE FROM relay_records WHERE key = ?").bind(key),
        ...projection(session, id),
        ...invalidateCommands(session, id, new Date().toISOString()),
      ]);
      return;
    }
    await this.session().prepare("DELETE FROM relay_records WHERE key = ?").bind(key).run();
  }

  async list({ prefix = "", limit = 100, cursor } = {}) {
    if (typeof prefix !== "string") throw new HttpError(400, "记录前缀无效");
    limit = pageLimit(limit, 100, 1000);
    const where = ["(expires_at IS NULL OR expires_at > ?)"];
    const params = [nowSeconds()];
    if (prefix) {
      where.push("key >= ?");
      params.push(prefix);
      const end = prefixEnd(prefix);
      if (end !== null) { where.push("key < ?"); params.push(end); }
    }
    if (cursor) {
      const value = decodeCursor(cursor, "records");
      if (value.prefix !== prefix || typeof value.key !== "string" || !value.key.startsWith(prefix)) throw new HttpError(400, "分页标识与查询不匹配");
      where.push("key > ?");
      params.push(value.key);
    }
    const result = await this.session().prepare(`SELECT key FROM relay_records WHERE ${where.join(" AND ")} ORDER BY key ASC LIMIT ?`).bind(...params, limit + 1).all();
    const complete = result.results.length <= limit;
    const rows = result.results.slice(0, limit);
    return {
      keys: rows.map((row) => ({ name: row.key })),
      list_complete: complete,
      cursor: complete ? "" : encodeCursor({ kind: "records", prefix, key: rows.at(-1).key }),
    };
  }

  async createEvent(item, { eventDays } = {}) {
    if (!isRecord(item)) throw new HttpError(400, "事件记录须为对象");
    deviceIdentifier(item.device_id);
    identifier(item.event_id, "事件标识");
    const key = keys.event(item.device_id, item.event_id);
    const receipt = await eventReceipt(item.device_id, item.event_id);
    const expiresAt = expiry(item.expires_at);
    const session = this.session();
    const now = nowSeconds();
    const runtime = eventDays !== undefined;
    const effectiveExpiry = runtime ? "CAST(unixepoch(json_extract(?, '$.received_at')) AS INTEGER) + 86400 * COALESCE((SELECT event_days FROM history_retention_policy WHERE id = 1), ?)" : "?";
    const serialized = JSON.stringify(item);
    const results = await session.batch([
      // Seed legacy receipts even for an expired physical parent. An expired ID
      // cannot become a new event merely because TTL hid its old JSON.
      session.prepare(`INSERT INTO history_receipts (scope, receipt, fingerprint, cleared)
        SELECT 'events', ?, COALESCE(json_extract(value, '$.fingerprint'), ''), CASE WHEN expires_at <= ? THEN 1 ELSE 0 END
        FROM relay_records WHERE key = ? AND json_valid(value)
        ON CONFLICT(scope, receipt) DO NOTHING`).bind(receipt, now, key),
      session.prepare(`INSERT INTO relay_records (key, value, expires_at, retention_revision)
        SELECT ?, json_set(?, '$.expires_at', calculated.expires_at), calculated.expires_at,
          ${runtime ? "COALESCE((SELECT revision FROM history_retention_policy WHERE id = 1), 0)" : "0"}
        FROM (SELECT ${effectiveExpiry} AS expires_at) calculated
        WHERE NOT EXISTS (SELECT 1 FROM history_receipts WHERE scope = 'events' AND receipt = ?)
        ON CONFLICT(key) DO NOTHING RETURNING key`).bind(key, serialized, ...(runtime ? [serialized, eventDays] : [expiresAt]), receipt),
      session.prepare(`INSERT INTO history_receipts (scope, receipt, fingerprint, cleared)
        SELECT 'events', ?, COALESCE(json_extract(value, '$.fingerprint'), ''), CASE WHEN expires_at <= ? THEN 1 ELSE 0 END
        FROM relay_records WHERE key = ? AND json_valid(value)
        ON CONFLICT(scope, receipt) DO NOTHING`).bind(receipt, now, key),
      session.prepare(`SELECT r.value FROM relay_records r JOIN history_receipts h ON h.scope = 'events' AND h.receipt = ?
        WHERE r.key = ? AND h.cleared = 0 AND (r.expires_at IS NULL OR r.expires_at > ?)`).bind(receipt, key, now),
      session.prepare("SELECT fingerprint FROM history_receipts WHERE scope = 'events' AND receipt = ?").bind(receipt),
    ]);
    const value = results[3].results[0]?.value;
    const savedFingerprint = results[4].results[0]?.fingerprint;
    if (item.fingerprint && savedFingerprint && savedFingerprint !== item.fingerprint) throw new HttpError(409, "该事件标识已用于另一条记录");
    if (!value) return { item: { device_id: item.device_id, event_id: item.event_id, type: item.type, routes: [], cleared: true }, created: false, cleared: true };
    const winner = JSON.parse(value);
    if (item.fingerprint && winner.fingerprint !== item.fingerprint) throw new HttpError(409, "该事件标识已用于另一条记录");
    // Native D1 meta.changes can include trigger writes; RETURNING identifies
    // the actual parent INSERT rather than counting watermark side effects.
    return { item: winner, created: results[1].results.length === 1 };
  }

  async eventIdsToRecord(deviceId, eventIds) {
    const session = this.session();
    const needed = new Set();
    const now = nowSeconds();
    for (let start = 0; start < eventIds.length; start += 100) {
      const probe = await Promise.all(eventIds.slice(start, start + 100).map(async (eventId) =>
        [eventId, await eventReceipt(deviceId, eventId)]));
      const results = await session.prepare(`
        WITH clock(cutoff) AS (VALUES (?)), candidates(event_id, receipt) AS (
          SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
        )
        SELECT candidate.event_id FROM candidates AS candidate CROSS JOIN clock
        LEFT JOIN history_receipts AS receipt ON receipt.scope = 'events' AND receipt.receipt = candidate.receipt
        LEFT JOIN relay_records AS event ON event.key = ? || candidate.event_id
        LEFT JOIN relay_records AS pending ON pending.key = ? || candidate.event_id
          AND (pending.expires_at IS NULL OR pending.expires_at > clock.cutoff)
        WHERE receipt.receipt IS NULL OR (receipt.cleared = 0 AND event.key IS NOT NULL
          AND (event.expires_at IS NULL OR event.expires_at > clock.cutoff)
          AND pending.key IS NULL AND EXISTS (${undeliveredRoutes}))
      `).bind(now, JSON.stringify(probe), keys.event(deviceId, ""), keys.pending(deviceId, "")).all();
      for (const row of results.results) needed.add(row.event_id);
    }
    return needed;
  }

  async ensureEventPending(deviceId, eventId) {
    const row = await this.session().prepare(`
      WITH clock(cutoff) AS (VALUES (?))
      INSERT INTO relay_records (key, value, expires_at)
      SELECT ?, ?, event.expires_at FROM relay_records AS event CROSS JOIN clock
      WHERE event.key = ? AND (event.expires_at IS NULL OR event.expires_at > clock.cutoff)
        AND EXISTS (${undeliveredRoutes})
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at
      WHERE relay_records.expires_at <= (SELECT cutoff FROM clock)
      RETURNING key
    `).bind(nowSeconds(), keys.pending(deviceId, eventId), JSON.stringify({ device_id: deviceId, event_id: eventId }),
      keys.event(deviceId, eventId)).first();
    return Boolean(row);
  }

  async clearEventPendingIfComplete(deviceId, eventId) {
    await this.session().prepare(`
      WITH clock(cutoff) AS (VALUES (?))
      DELETE FROM relay_records WHERE key = ? AND NOT EXISTS (
        SELECT 1 FROM relay_records AS event CROSS JOIN clock
        WHERE event.key = ? AND (event.expires_at IS NULL OR event.expires_at > clock.cutoff)
          AND EXISTS (${undeliveredRoutes})
      )
    `).bind(nowSeconds(), keys.pending(deviceId, eventId), keys.event(deviceId, eventId)).run();
  }

  async listEvents({ device, type, limit = 30, cursor } = {}) {
    if (device) deviceIdentifier(device);
    if (type && (typeof type !== "string" || type.length > 80)) throw new HttpError(400, "事件类型无效");
    limit = pageLimit(limit);
    const filters = { device: device || "", type: type || "" };
    const where = ["key GLOB 'events:*'", "json_valid(value)", "json_extract(value, '$.received_at') IS NOT NULL", "(expires_at IS NULL OR expires_at > ?)"];
    const params = [nowSeconds()];
    if (device) { where.push("json_extract(value, '$.device_id') = ?"); params.push(device); }
    if (type) { where.push("json_extract(value, '$.type') = ?"); params.push(type); }
    if (cursor) {
      const value = decodeCursor(cursor, "events");
      if (JSON.stringify(value.filters) !== JSON.stringify(filters) || typeof value.time !== "string" || typeof value.key !== "string" || !value.key.startsWith("events:")) {
        throw new HttpError(400, "分页标识与查询不匹配");
      }
      where.push("(json_extract(value, '$.received_at') < ? OR (json_extract(value, '$.received_at') = ? AND key < ?))");
      params.push(value.time, value.time, value.key);
    }
    const result = await this.session().prepare(`
      SELECT key, value, json_extract(value, '$.received_at') AS received_at FROM relay_records
      WHERE ${where.join(" AND ")} ORDER BY json_extract(value, '$.received_at') DESC, key DESC LIMIT ?
    `).bind(...params, limit + 1).all();
    const rows = result.results.slice(0, limit);
    return {
      items: rows.map((row) => JSON.parse(row.value)),
      cursor: result.results.length <= limit ? null : encodeCursor({ kind: "events", filters, time: rows.at(-1).received_at, key: rows.at(-1).key }),
    };
  }

  async cleanup(limit = 200) {
    limit = pageLimit(limit, 200, 200);
    const history = await cleanupExpiredHistory({ DATA: this }, "events", limit);
    if (history.deleted >= limit) return { deleted: history.deleted };
    // History parents and their result/lease children use the guarded eraser;
    // deleting terminal sent markers by generic TTL could re-send a live event.
    const result = await this.session().prepare(`
      DELETE FROM relay_records WHERE key IN (SELECT key FROM relay_records
        WHERE expires_at IS NOT NULL AND expires_at <= ?
          AND key NOT GLOB 'events:*' AND key NOT GLOB 'timeline:*' AND key NOT GLOB 'pending:*'
          AND key NOT GLOB 'deliveries:*' AND key NOT GLOB 'sent:*' AND key NOT GLOB 'delivery-leases:*'
          AND key NOT GLOB 'devices:*' AND key NOT GLOB 'device-tokens:*' AND key NOT GLOB 'latest:*'
          AND key NOT GLOB 'channels:*' AND key NOT GLOB 'templates:*' AND key NOT GLOB 'rules:*' AND key NOT GLOB 'jobs:*'
        ORDER BY expires_at, key LIMIT ?)
    `).bind(nowSeconds(), limit - history.deleted).run();
    return { deleted: history.deleted + changes(result) };
  }

  async getDeviceRecord(id) {
    deviceIdentifier(id);
    return deviceRecord(await this.session().prepare("SELECT * FROM device_registry WHERE id = ?").bind(id).first());
  }

  // Trusted bootstrap/import primitive, also used by local fixtures. Public
  // HTTP/WSS enrollment must use requestDeviceClaim and an admin decision.
  async registerDevice(id, identity, hash) {
    deviceIdentifier(id);
    if (!isRecord(identity) || !["imei", "sn"].includes(identity.identity_type) || typeof identity.identity_value !== "string" || !identity.identity_value || identity.identity_value.length > 64) {
      throw new HttpError(400, "硬件标识无效");
    }
    hash = hashText(hash);
    const now = new Date().toISOString();
    const device = {
      id, name: `设备 ${identity.identity_value.slice(-4)}`, enabled: true, enrollment: "automatic",
      identity_type: identity.identity_type, identity_value: identity.identity_value, created_at: now, updated_at: now,
    };
    const session = this.session();
    const results = await session.batch([
      session.prepare("SELECT id FROM device_registry WHERE id = ?").bind(id),
      session.prepare(`
        INSERT INTO device_registry (id, device_json, token_hash, revoked_hash, enabled, deleted, credential_version)
        VALUES (?, ?, ?, NULL, 1, 0, 1)
        ON CONFLICT(id) DO UPDATE SET token_hash = excluded.token_hash, revoked_hash = NULL,
          credential_version = device_registry.credential_version + 1, command_session = NULL,
          device_json = json_set(device_registry.device_json, '$.updated_at', ?)
        WHERE device_registry.deleted = 0 AND device_registry.enabled = 1 AND device_registry.token_hash IS NULL
          AND (device_registry.revoked_hash IS NULL OR device_registry.revoked_hash <> excluded.token_hash)
      `).bind(id, JSON.stringify(device), hash, now),
      ...projection(session, id),
      ...invalidateCommands(session, id, now),
      session.prepare("SELECT * FROM device_registry WHERE id = ?").bind(id),
    ]);
    const record = deviceRecord(results.at(-1).results[0]);
    if (record.deleted) throw new HttpError(410, "该设备已删除");
    if (!record.device.enabled) throw new HttpError(403, "设备已停用");
    if (record.hash !== hash) {
      throw new HttpError(409, record.revokedHash === hash ? "该设备需要使用新的登记凭据" : "该硬件标识已绑定其他凭据");
    }
    return { record, created: results[0].results.length === 0 };
  }

  async updateDeviceRecord(id, patch) {
    deviceIdentifier(id);
    if (!isRecord(patch)) throw new HttpError(400, "设备更新须为对象");
    const jsonParts = [];
    const params = [];
    if (patch.name !== undefined) {
      jsonParts.push("'$.name', ?");
      params.push(text(patch.name, "名称", { required: true }));
    }
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== "boolean") throw new HttpError(400, "启用状态须为布尔值");
      jsonParts.push("'$.enabled', json(?)");
      params.push(patch.enabled ? "true" : "false");
    }
    if (!jsonParts.length) {
      const record = await this.getDeviceRecord(id);
      if (!record || record.deleted) throw new HttpError(404, "记录不存在");
      return record;
    }
    const now = new Date().toISOString();
    jsonParts.push("'$.updated_at', ?");
    params.push(now);
    const session = this.session();
    return this.deviceMutation(session, id, [session.prepare(`
      UPDATE device_registry SET device_json = json_set(device_json, ${jsonParts.join(", ")})
      ${patch.enabled === undefined ? "" : ", enabled = ?"}${patch.enabled === false ? ", command_session = NULL" : ""} WHERE id = ? AND deleted = 0
    `).bind(...params, ...(patch.enabled === undefined ? [] : [patch.enabled ? 1 : 0]), id)], now);
  }

  async rebindDeviceRecord(id) {
    deviceIdentifier(id);
    const now = new Date().toISOString();
    const session = this.session();
    return this.deviceMutation(session, id, [session.prepare(`
      UPDATE device_registry SET revoked_hash = token_hash, token_hash = NULL, command_session = NULL,
        credential_version = credential_version + 1, device_json = json_set(device_json, '$.updated_at', ?)
      WHERE id = ? AND deleted = 0 AND token_hash IS NOT NULL
    `).bind(now, id)], now);
  }

  async provisionDeviceRecord(id, { expectedVersion, hash } = {}) {
    deviceIdentifier(id);
    hash = hashText(hash);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || expectedVersion >= Number.MAX_SAFE_INTEGER) throw new HttpError(400, "设备凭据版本无效");
    const now = new Date().toISOString();
    const session = this.session();
    return this.deviceMutation(session, id, [session.prepare(`
      UPDATE device_registry SET revoked_hash = COALESCE(token_hash, revoked_hash), token_hash = ?,
        credential_version = credential_version + 1, command_session = NULL,
        device_json = json_set(device_json, '$.updated_at', ?)
      WHERE id = ? AND deleted = 0 AND enabled = 1 AND credential_version = ?
        AND token_hash IS NOT ? AND revoked_hash IS NOT ?
      RETURNING credential_version
    `).bind(hash, now, id, expectedVersion, hash, hash)], now, false, (record, results) => {
      if (record.device.enabled === false) throw new HttpError(403, "设备已停用");
      if (changes(results[0]) !== 1 || results[0].results[0]?.credential_version !== expectedVersion + 1
        || record.credentialVersion !== expectedVersion + 1 || record.hash !== hash || record.commandSession !== null) {
        throw new HttpError(409, "设备凭据版本已变更，或凭据已使用、撤销，请刷新后重试");
      }
    }, { sql: "EXISTS (SELECT 1 FROM device_registry WHERE id = ? AND credential_version = ? AND token_hash = ? AND enabled = 1 AND deleted = 0)",
      params: [id, expectedVersion + 1, hash] });
  }

  async deleteDeviceRecord(id) {
    deviceIdentifier(id);
    const now = new Date().toISOString();
    const session = this.session();
    return this.deviceMutation(session, id, [session.prepare(`
      UPDATE device_registry SET device_json = json_object('id', id), enabled = 0, deleted = 1,
        revoked_hash = COALESCE(token_hash, revoked_hash), token_hash = NULL, command_session = NULL,
        credential_version = credential_version + 1 WHERE id = ? AND deleted = 0
    `).bind(id)], now, true);
  }

  async deviceMutation(session, id, statements, now, allowDeleted = false, verify, guard) {
    const results = await session.batch([
      ...statements, ...projection(session, id, guard), ...invalidateCommands(session, id, now, guard),
      session.prepare("SELECT * FROM device_registry WHERE id = ?").bind(id),
    ]);
    const record = deviceRecord(results.at(-1).results[0]);
    if (!record || (!allowDeleted && record.deleted)) throw new HttpError(404, "记录不存在");
    if (verify) verify(record, results);
    return record;
  }

  async claimDelivery(deviceId, eventId, channelId, expiresAt, now = Date.now()) {
    deviceIdentifier(deviceId);
    identifier(eventId, "事件标识");
    identifier(channelId, "渠道标识");
    if (!Number.isFinite(now)) throw new TypeError("Lease time must be milliseconds");
    const deadline = Math.min(expiry(expiresAt) ?? Math.ceil(now / 1000) + 45, Math.ceil(now / 1000) + 45);
    if (deadline <= Math.floor(now / 1000)) return null;
    const owner = crypto.randomUUID();
    const key = `delivery-leases:${deviceId}:${eventId}:${channelId}`;
    const result = await this.session().prepare(`
      INSERT INTO relay_records (key, value, expires_at)
      SELECT ?, ?, MIN(COALESCE(p.expires_at, ?), ?) FROM relay_records p
      WHERE p.key = ? AND (p.expires_at IS NULL OR p.expires_at > ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at
      WHERE json_extract(relay_records.value, '$.lease_until') <= ?
      RETURNING key
    `).bind(key, JSON.stringify({ owner, lease_until: now + 45_000 }), deadline, deadline,
      keys.event(deviceId, eventId), Math.floor(now / 1000), now).all();
    return result.results.length ? owner : null;
  }

  async updateLatestStatus(deviceId, event) {
    deviceIdentifier(deviceId);
    const key = keys.latest(deviceId);
    for (let attempt = 0; attempt < 8; attempt++) {
      const session = this.session();
      const row = await session.prepare("SELECT value FROM relay_records WHERE key = ?").bind(key).first();
      const latest = row ? JSON.parse(row.value) : {};
      if (latest.last_seen >= event.received_at) return false;
      const value = JSON.stringify({ ...latest, last_seen: event.received_at, last_event_type: event.type,
        status: { ...latest.status, ...event.status } });
      const saved = row
        ? await session.prepare("UPDATE relay_records SET value = ?, expires_at = NULL WHERE key = ? AND value = ? RETURNING key")
          .bind(value, key, row.value).first()
        : await session.prepare("INSERT INTO relay_records (key, value, expires_at) VALUES (?, ?, NULL) ON CONFLICT(key) DO NOTHING RETURNING key")
          .bind(key, value).first();
      if (saved) return true;
    }
    throw new HttpError(503, "设备状态并发更新，请稍后重试");
  }

  async releaseDelivery(deviceId, eventId, channelId, owner) {
    if (typeof owner !== "string" || !owner) return;
    await this.session().prepare("DELETE FROM relay_records WHERE key = ? AND json_extract(value, '$.owner') = ?")
      .bind(`delivery-leases:${deviceId}:${eventId}:${channelId}`, owner).run();
  }
}
