import { dataStore, pairingCode, requestDeviceClaim } from "./db.js";
import { closeDeviceConnection } from "./realtime.js";
import { deviceBearer, digest, matchesDigest } from "./security.js";
import { deviceIdentifier, HttpError, jsonResponse, readBody, text } from "./store.js";

export function hardwareIdentity(input) {
  const type = input.identity_type;
  if (type !== "imei" && type !== "sn") throw new HttpError(400, "设备标识类型须为 IMEI 或 SN");
  const raw = text(input.identity_value, "硬件标识", { max: 64, required: true });
  const value = type === "sn" ? raw.toUpperCase() : raw;
  const valid = type === "imei"
    ? /^\d{15}$/.test(value) && !/^0+$/.test(value)
    : /^[A-Za-z0-9][A-Za-z0-9_.-]{2,63}$/.test(raw);
  if (!valid) throw new HttpError(400, `无效的 ${type.toUpperCase()}`);
  return { identity_type: type, identity_value: value };
}

function deviceView(record) {
  return { ...record.device, enrollment_pending: !record.hash, credential_version: record.credentialVersion };
}

export async function deviceRegistry(env, id, command) {
  const store = dataStore(env);
  const current = await store.getDeviceRecord(id);
  if (command.action === "authenticate") {
    if (current?.deleted || current?.device.enabled === false) throw new HttpError(403, "设备已停用或已删除");
    if (!matchesDigest(command.hash, current?.hash)) throw new HttpError(401, "设备令牌无效");
    return { item: deviceView(current) };
  }
  if (command.action === "delete" && current?.deleted) return { ok: true };
  if (!current || current.deleted) throw new HttpError(404, "记录不存在");
  if (command.action === "get") return { item: deviceView(current) };
  if (command.action === "update") {
    const record = await store.updateDeviceRecord(id, { name: command.name, enabled: command.enabled });
    if (!record.device.enabled) await closeDeviceConnection(env, id);
    return { item: deviceView(record) };
  }
  if (command.action === "rebind") {
    const record = await store.rebindDeviceRecord(id);
    await closeDeviceConnection(env, id);
    return { item: deviceView(record) };
  }
  if (command.action === "delete") {
    await store.deleteDeviceRecord(id);
    await closeDeviceConnection(env, id);
    return { ok: true };
  }
  throw new HttpError(404, "操作不存在");
}

async function registrationLimit(request, env) {
  const limiter = env.RELAY_REGISTRATION_LIMIT;
  if (!limiter) throw new HttpError(503, "设备登记暂不可用");
  const source = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!(await limiter.limit({ key: source })).success) {
    return jsonResponse({ ok: false, error: "登记请求过于频繁，请稍后重试" }, 429, { "Retry-After": "60" });
  }
  return null;
}

function claimResponse(item) {
  const pending = item.state === "pending";
  const status = pending ? 202 : item.state === "expired" ? 410 : item.state === "rejected" ? 403 : 409;
  return jsonResponse({
    ok: false, pending, enrollment_pending: true, state: item.state,
    device_id: item.device_id, claim_id: item.id, generation: item.generation, expires_at: item.expires_at,
    error: pending ? "设备等待管理员核对配对码并批准" : item.state === "expired" ? "设备申请已过期，请联系管理员重新开放"
      : item.state === "rejected" ? "设备申请已被拒绝，请联系管理员" : "设备绑定已变更，请联系管理员",
  }, status, pending ? { "Retry-After": "60" } : {});
}

// HTTP registration and WSS share this gate. Unapproved credentials can only
// create a digest-only claim; they cannot acquire a registry, session or hello.
// Active matching credentials retain the read-only fast path (even old firmware
// without a pairing header), and are unaffected by pending-claim capacity/limits.
export async function enrollIdentity(request, env, input, { token = deviceBearer(request), deviceId } = {}) {
  if (!token) throw new HttpError(401, "设备令牌无效");
  const identity = hardwareIdentity(input);
  const id = `auto~${await digest(`${identity.identity_type}:${identity.identity_value}`)}`;
  if (deviceId !== undefined && deviceIdentifier(deviceId) !== id) {
    throw new HttpError(403, "设备标识与硬件标识不匹配");
  }
  const hash = await digest(token);
  const store = dataStore(env);
  const current = await store.getDeviceRecord(id);
  if (current && !current.deleted) {
    if (!current.device.enabled) throw new HttpError(403, "设备已停用");
    if (matchesDigest(hash, current.hash)) return { id, hash, record: current, created: false };
    if (current.hash || matchesDigest(hash, current.revokedHash)) {
      throw new HttpError(409, "该硬件标识已绑定其他凭据，或该凭据已撤销");
    }
  }
  const response = await registrationLimit(request, env);
  if (response) return { response };
  const code = pairingCode(request.headers.get("X-Relay-Claim-Code"));
  const result = await requestDeviceClaim(env, id, identity, hash, code);
  // An approval may have won while this request was waiting for its limiter.
  if (result.record) return { id, hash, record: result.record, created: false };
  return { response: claimResponse(result.item) };
}

export async function registerDevice(request, env) {
  if (request.method !== "POST") throw new HttpError(405, "请使用 POST 登记设备");
  const token = deviceBearer(request);
  if (!token) throw new HttpError(401, "设备令牌无效");
  const input = await readBody(request, 1024);
  if (input.version !== 1) throw new HttpError(400, "仅支持版本 1 的设备登记协议");
  const result = await enrollIdentity(request, env, input, { token });
  if (result.response) return result.response;
  return jsonResponse({ ok: true, device_id: result.id }, result.created ? 201 : 200);
}

export async function authenticateAutomaticDevice(env, id, token) {
  const { item } = await deviceRegistry(env, id, { action: "authenticate", hash: await digest(token) });
  return item;
}
