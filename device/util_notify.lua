local util_notify = {}
-- 公共固件在本机 FSKV 持有唯一凭据；旧静态认证模块从不加载。
local auth = require "util_auth"

local WAKE, WS_READY = "DEVICE_EVENTS_QUEUED", "DEVICE_WS_READY"
local IMPORTANT_PREFIX, NORMAL_PREFIX = "ev1h-", "ev1l-"
local MAX_RECORDS, PRIORITY_RESERVE, MAX_BODY_BYTES = 32, 24, 4095
local MAX_SEQUENCE, AUTO_ID_BYTES, SCOPE_BYTES = 2147483647, 48, 40
local BINDING_BYTES = AUTO_ID_BYTES + 2 - #"false"
local BACKOFF_MIN, BACKOFF_MAX = 5000, 300000
local KINDS = {
    ["sms.received"] = true,
    ["call.incoming"] = true,
    ["call.disconnected"] = true,
    ["device.boot"] = false,
    ["device.heartbeat"] = false,
    ["device.test"] = false,
    ["device.location"] = false,
    ["device.traffic"] = false,
    ["uart.received"] = false,
}

-- 正文、归属和回执均只在本次开机的有界 RAM 队列中；重启全部丢弃。
local pending = {}
local sequence = 0
local ready, boot_nonce, destination

local function encodeJson(value)
    local ok, body = pcall(json.encode, value)
    if ok and type(body) == "string" and body ~= "" then return body end
end

local function getBootNonce()
    if boot_nonce then return boot_nonce end
    if not crypto or type(crypto.trng) ~= "function" then return end
    local ok, random = pcall(crypto.trng, 12)
    if ok and type(random) == "string" and #random == 12 then
        boot_nonce = (random:gsub(".", function(byte) return string.format("%02x", byte:byte()) end))
    end
    return boot_nonce -- 无 TRNG 时拒绝入队，不使用时钟或持久计数器代替。
end

function util_notify.status()
    return { queued = #pending, capacity = MAX_RECORDS, priority_reserve = PRIORITY_RESERVE,
        max_body_bytes = MAX_BODY_BYTES }
end

function util_notify.add(kind, data, status, occurred_at)
    local important = KINDS[kind]
    if important == nil or type(data) ~= "table" or (status ~= nil and type(status) ~= "table")
        or (occurred_at ~= nil and (type(occurred_at) ~= "number" or occurred_at % 1 ~= 0)) then return false end
    if not ready then
        log.warn("util_notify", "事件未入队，RAM 队列未初始化", kind)
        return false
    end
    local limit = important and MAX_RECORDS or MAX_RECORDS - PRIORITY_RESERVE
    if #pending >= limit or sequence >= MAX_SEQUENCE then
        log.warn("util_notify", "事件未入队，RAM 队列或本次开机 ID 已满", kind)
        return false
    end
    local nonce = getBootNonce()
    if not nonce then
        log.error("util_notify", "事件未入队，TRNG 不可用", kind)
        return false
    end
    local prefix = important and IMPORTANT_PREFIX or NORMAL_PREFIX
    local id = prefix .. string.format("%010d", sequence + 1) .. "-" .. nonce
    local body = encodeJson({ version = 1, device_id = false, event_id = id, type = kind,
        occurred_at = occurred_at, data = data, status = status })
    -- 为固定长度 autoID 预留空间；上限针对绑定后的完整事件 JSON 正文。
    if not body or #body + BINDING_BYTES > MAX_BODY_BYTES then
        log.warn("util_notify", "事件未入队，编码失败或正文超长", kind)
        return false
    end
    sequence = sequence + 1
    pending[#pending + 1] = { id = id, important = important, body = body, device_id = false }
    sys.publish(WAKE)
    return true
end

local function eventBody(item, client)
    if not client.is_current() then return end
    if item.device_id == false then
        local ok, event = pcall(json.decode, item.body)
        if not ok or type(event) ~= "table" then return end
        event.device_id = client.device_id
        local body = encodeJson(event)
        if not body or #body > MAX_BODY_BYTES then return end
        item.body, item.device_id, item.scope = body, client.device_id, client.scope
    end
    if item.device_id == client.device_id and item.scope == client.scope then return item.body end
end

local function deliver(item, client)
    local body = eventBody(item, client)
    if not body then return false, "事件归属或编码不可用" end
    if not client.transport then return false, "WSS 未就绪" end
    local accepted, rejected = client.transport:sendEvent(body, item.id)
    if accepted then return true end -- 匹配回执直接释放 RAM，不存在持久删除或清理重试。
    if rejected then
        log.warn("util_notify", "服务拒绝事件，丢弃 RAM 记录", rejected)
        return true
    end
    return false, "WSS 回执未确认"
end

local function nextIndex(client)
    local first
    for index, item in ipairs(pending) do
        if item.device_id == false or (item.device_id == client.device_id and item.scope == client.scope) then
            if item.important then return index end
            first = first or index
        end
    end
    return first
end

local function sendLoop(client)
    local delay = 0
    while true do
        local index = client.device_id and nextIndex(client)
        if not client.is_current() then
            sys.waitUntil(WAKE, 60000)
        elseif not client.transport or not client.transport.ready then
            sys.waitUntil(WS_READY)
        elseif not index then
            sys.waitUntil(WAKE)
        else
            local item = pending[index]
            local done, code = deliver(item, client)
            table.remove(pending, index)
            if done then
                delay = 0
            else
                pending[#pending + 1] = item
                delay = delay == 0 and BACKOFF_MIN or math.min(delay * 2, BACKOFF_MAX)
                log.warn("util_notify", "本次开机稍后重试 RAM 事件", code, delay)
                sys.waitUntil(WS_READY, delay)
            end
        end
    end
end

local function getDestination()
    local base = auth.serverBase(config.SERVER_URL)
    if not base then return nil, "请配置事件服务的 HTTPS 基础地址" end
    local fallback = auth.serverBase(config.WSS_FALLBACK_URL)
    if config.WSS_FALLBACK_URL and config.WSS_FALLBACK_URL ~= "" and not fallback then
        log.warn("util_notify", "备用 WSS 地址无效，仅使用主入口")
    end
    local ca = config.SERVER_CA_PEM
    if ca == nil or ca == "" then ca = require "server_ca" end
    if type(ca) ~= "string" or not ca:find("-----BEGIN CERTIFICATE-----", 1, true) then
        return nil, "事件服务的 CA PEM 无效"
    end
    local digest = auth.sha256(base)
    if not digest then return nil, "无法推导事件服务标识" end
    local scope = digest:sub(1, SCOPE_BYTES)
    local authentication = auth.new(base)
    local kind, value, id, token, pairing_code, preparation_failure
    local client = { base = base, fallback = fallback, ca = ca, scope = scope, prepared = false }
    client.is_current = function()
        if destination ~= client or auth.serverBase(config.SERVER_URL) ~= base
            or auth.serverBase(config.WSS_FALLBACK_URL) ~= fallback or client.fallback ~= fallback
            or client.base ~= base or client.scope ~= scope or client.ca ~= ca then return false end
        if not kind then
            return not client.prepared and client.identity_type == nil and client.identity_value == nil
                and client.device_id == nil and client.token == nil and client.pairing_code == nil
        end
        return client.prepared == true and client.identity_type == kind and client.identity_value == value
            and client.device_id == id and client.token == token and client.pairing_code == pairing_code
    end
    client.prepare = function()
        if preparation_failure then return false, preparation_failure end
        if not client.is_current() then return false, "服务或本地凭据归属已变更" end
        local ok, credential, err = pcall(authentication.prepare)
        if not ok then
            preparation_failure = "auth_prepare_exception"
            return false, preparation_failure
        end
        if not credential then return false, err end
        kind, value, id, token, pairing_code = credential.identity_type, credential.identity_value,
            credential.device_id, credential.token, credential.pairing_code
        client.identity_type, client.identity_value, client.device_id = kind, value, id
        client.token, client.pairing_code, client.prepared = token, pairing_code, true
        return client.is_current()
    end
    return client
end

function util_notify.init(client_version)
    if ready then return end
    ready = true
    log.info("util_notify", "应用事件队列仅在 RAM，重启丢弃", "capacity", MAX_RECORDS)
    local err
    destination, err = getDestination()
    if destination then
        -- 开机即选择身份、初始化并核对本地凭据，不等联网；身份尚未就绪时由重连任务再准备。
        local prepared, preparation_error = destination.prepare()
        if not prepared then log.warn("util_notify", "本地设备凭据未就绪", preparation_error) end
        destination.transport = require("util_transport").start(destination, client_version)
        sys.taskInit(sendLoop, destination)
    else
        log.error("util_notify", err)
    end
end

return util_notify
