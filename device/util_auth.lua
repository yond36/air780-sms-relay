local util_auth = {}

-- 同一份业务固件只带公共 URL/CA；不加载、迁移或保留旧的静态认证模块。
local STORAGE_KEY = "relay_auth"
util_auth.STORAGE_KEY = STORAGE_KEY
local VERSION, TOKEN_BYTES, MAX_CAPSULE_BYTES, MAX_BASE_BYTES = 1, 43, 1024, 512
local MAX_ENUM_KEYS, PAIRING_ATTEMPTS = 1024, 16
local FIELDS = { version = true, url = true, identity_type = true, identity_value = true,
    token = true, pairing_code = true }

local function validToken(value)
    return type(value) == "string" and #value == TOKEN_BYTES and value:match("^[A-Za-z0-9_%-]+$") ~= nil
end

local function validPairingCode(value)
    return type(value) == "string" and #value == 8 and value:match("^[0-9]+$") ~= nil
end

function util_auth.sha256(value)
    if not crypto or type(crypto.sha256) ~= "function" then return end
    local ok, digest = pcall(crypto.sha256, value)
    if ok and type(digest) == "string" and #digest == 64 and digest:match("^[A-Fa-f0-9]+$") then
        return digest:lower()
    end
end

local function base64url(raw)
    if type(raw) ~= "string" or #raw ~= 32 or not crypto or type(crypto.base64_encode) ~= "function" then return end
    local ok, encoded = pcall(crypto.base64_encode, raw)
    if not ok or type(encoded) ~= "string" then return end
    encoded = encoded:gsub("%+", "-"):gsub("/", "_"):gsub("=+$", "")
    if validToken(encoded) then return encoded end
end

function util_auth.normalizeIdentity(kind, value)
    if type(value) ~= "string" then return end
    value = value:match("^%s*(.-)%s*$")
    if kind == "imei" then
        if #value == 15 and value ~= "000000000000000" and value:match("^[0-9]+$") then return value end
    elseif kind == "sn" then
        value = value:upper()
        if #value >= 3 and #value <= 64 and value:match("^[A-Z0-9][A-Z0-9_.%-]+$") then return value end
    end
end

function util_auth.automaticId(kind, value)
    if not value or util_auth.normalizeIdentity(kind, value) ~= value then return end
    local hex = util_auth.sha256(kind .. ":" .. value)
    if not hex then return end
    local raw = hex:gsub("..", function(pair) return string.char(tonumber(pair, 16)) end)
    local digest = base64url(raw)
    if digest then return "auto~" .. digest end
end

function util_auth.serverBase(url)
    if type(url) ~= "string" or #url > MAX_BASE_BYTES or url:find("[%c%s?#\\]") then return end
    local authority, path = url:match("^https://([^/]+)(.*)$")
    if not authority then return end
    local host, port = authority:match("^([A-Za-z0-9.%-]+):([0-9]+)$")
    host = host or authority:match("^([A-Za-z0-9.%-]+)$")
    -- 使用域名，使 LuatOS 校验服务端证书的主机名；不接受 IP 或明文退路。
    if not host or #host > 253 or not host:find("[A-Za-z]") then return end
    port = tonumber(port)
    if port and (port < 1 or port > 65535) then return end
    local suffix = port and port ~= 443 and ":" .. port or ""
    return "https://" .. host:lower() .. suffix .. (path:gsub("/+$", ""))
end

local function actualIdentity(kind)
    local read = mobile and mobile[kind]
    if type(read) ~= "function" then return end
    local ok, value = pcall(read)
    if ok then return util_auth.normalizeIdentity(kind, value) end
end

local function random(length)
    if not crypto or type(crypto.trng) ~= "function" then return end
    local ok, bytes = pcall(crypto.trng, length)
    if ok and type(bytes) == "string" and #bytes == length then return bytes end
end

local function newPairingCode()
    -- 4 字节无符号样本的 [0, 4.2e9) 恰有 42 * 1e8 个值，拒绝尾部再取模无偏。
    -- 用浮点常量在乘法前提升，避免 32 位 Lua 整数溢出；最多重采样 16 次，失败闭锁。
    for _ = 1, PAIRING_ATTEMPTS do
        local bytes = random(4)
        if not bytes then return end
        local sample = bytes:byte(1) * 16777216.0 + bytes:byte(2) * 65536.0
            + bytes:byte(3) * 256.0 + bytes:byte(4)
        if sample < 4200000000.0 then return string.format("%08d", sample % 100000000.0) end
    end
end

local function keyAbsent(storage)
    if type(storage.iter) ~= "function" or type(storage.next) ~= "function" then
        return nil, "auth_storage_iter_unavailable"
    end
    local ok, iterator, iteration_error = pcall(storage.iter)
    -- 官方 iter 返回 offset userdata；next 对其指针直接解引用，不能传 nil/table/其他假迭代器。
    if not ok or iteration_error ~= nil or type(iterator) ~= "userdata" then
        return nil, "auth_storage_iter"
    end
    local seen = {}
    for count = 0, MAX_ENUM_KEYS do
        local key
        ok, key, iteration_error = pcall(storage.next, iterator)
        if not ok or iteration_error ~= nil then return nil, "auth_storage_iter" end
        -- 原生 next 把 EOF 和底层未上抛的目录 I/O 错误都折叠成 nil，Lua 不能区分；
        -- 这里只能依照公开 API 将 nil 视作枚举结束。显式错误/坏返回值一律闭锁。
        if key == nil then return true end
        if type(key) ~= "string" or #key == 0 or #key > 63 or key:find("[%c/\\]") then
            return nil, "auth_storage_iter"
        end
        if key == STORAGE_KEY then return false, "auth_storage_unreadable" end
        if seen[key] or count == MAX_ENUM_KEYS then return nil, "auth_storage_iter" end
        seen[key] = true -- 只存键名用于检测循环；绝不 get 其他键的值，也不打印其他键名。
    end
    return nil, "auth_storage_iter"
end

local function validCapsule(record)
    if type(record) ~= "table" then return false end
    for field in pairs(record) do if not FIELDS[field] then return false end end
    return record.version == VERSION and type(record.url) == "string"
        and util_auth.serverBase(record.url) == record.url
        and (record.identity_type == "imei" or record.identity_type == "sn")
        and type(record.identity_value) == "string"
        and util_auth.normalizeIdentity(record.identity_type, record.identity_value) == record.identity_value
        and validToken(record.token) and validPairingCode(record.pairing_code)
end

-- 每个 handle 只准备一次认证存储；已有胶囊决定要核对的设备标识。错误只返回静态标签。
-- 工厂及纯规范化函数可供离线模拟注入 mobile/crypto/json/fskv，不需要硬件或文件凭据。
function util_auth.new(base)
    local kind, value, capsule, credential, failure
    local function fail(reason)
        failure = reason
        return nil, reason
    end
    local function loadOrCreateCapsule(kind, value)
        -- LuatOS 原生库可通过只读 ROM 表提供，检查所需函数。
        local storage = fskv
        if not storage or type(storage.init) ~= "function"
            or type(storage.get) ~= "function" or type(storage.set) ~= "function" then
            return fail("auth_storage_unavailable")
        end
        if not json or type(json.encode) ~= "function" or type(json.decode) ~= "function" then
            return fail("auth_json_unavailable")
        end
        -- 已获授权调用 init。官方 components/fskv/luat_fskv.c 在 littlefs 挂载失败时可能
        -- 格式化整个 FSKV 分区再挂载；不能把 init 描述成绝不擦除。应用从不 clear/删除键，
        -- 只有 get 为 nil 时才枚举键名核验缺失，始终不读取其他键的值。
        local ok, initialized = pcall(storage.init)
        if not ok or initialized ~= true then return fail("auth_storage_init") end
        local stored, read_error
        ok, stored, read_error = pcall(storage.get, STORAGE_KEY)
        if not ok or read_error ~= nil then return fail("auth_storage_read") end
        local generated, id
        if stored == nil then
            -- get 的 nil 本身不能证明不存在，必须先用键名枚举核验。若键已存在但不可读，
            -- 或枚举不可用/失败，闭锁且不生成令牌；不因每次 nil 就覆盖或轮换旧凭据。
            local absent, absence_error = keyAbsent(storage)
            if not absent then return fail(absence_error) end
            id = util_auth.automaticId(kind, value)
            if not id then return fail("auth_digest_unavailable") end
            local token = base64url(random(32))
            local pairing_code = token and newPairingCode()
            if not token or not pairing_code then return fail("auth_random_unavailable") end
            generated = { version = VERSION, url = base, identity_type = kind, identity_value = value,
                token = token, pairing_code = pairing_code }
            local body
            ok, body = pcall(json.encode, generated)
            if not ok or type(body) ~= "string" or body == "" or #body > MAX_CAPSULE_BYTES then
                return fail("auth_capsule_encode")
            end
            local written
            ok, written = pcall(storage.set, STORAGE_KEY, body)
            if not ok or written ~= true then return fail("auth_storage_write") end
            local readback
            ok, readback, read_error = pcall(storage.get, STORAGE_KEY)
            if not ok or read_error ~= nil or type(readback) ~= "string" or readback ~= body then
                return fail("auth_storage_verify")
            end
            -- 只有完整写入且原字节精确回读后，才允许把令牌交给 TLS 握手。
            stored = readback
        end
        if type(stored) ~= "string" or #stored == 0 or #stored > MAX_CAPSULE_BYTES then
            return fail("auth_capsule_invalid")
        end
        local record
        ok, record = pcall(json.decode, stored)
        if not ok or not validCapsule(record) then return fail("auth_capsule_invalid") end
        if record.url ~= base or (generated and (record.identity_type ~= kind or record.identity_value ~= value)) then
            return fail("auth_scope_mismatch")
        end
        if generated and (record.token ~= generated.token or record.pairing_code ~= generated.pairing_code) then
            return fail("auth_storage_verify")
        end
        return record, nil, id
    end
    local function prepare()
        if failure then return nil, failure end
        if type(base) ~= "string" or util_auth.serverBase(base) ~= base then return fail("auth_server_url") end
        local actual, id
        if kind then
            actual = actualIdentity(kind)
        else
            -- 至少有一个可读标识时才访问 FSKV；只有新建胶囊才优先选择 IMEI。
            local imei = actualIdentity("imei")
            local sn = not imei and actualIdentity("sn")
            if not imei and not sn then return nil, "identity_unavailable" end
            local err
            capsule, err, id = loadOrCreateCapsule(imei and "imei" or "sn", imei or sn)
            if not capsule then return nil, err end
            kind, value = capsule.identity_type, capsule.identity_value
            if kind == "imei" then
                actual = imei
            else
                actual = sn or actualIdentity("sn")
            end
        end
        if not actual then return nil, "identity_unavailable" end
        if actual ~= value then return fail(credential and "identity_changed" or "auth_scope_mismatch") end
        if credential then return credential end
        id = id or util_auth.automaticId(kind, value)
        if not id then return fail("auth_digest_unavailable") end
        credential = { version = VERSION, url = base, device_id = id, identity_type = kind,
            identity_value = value, token = capsule.token, pairing_code = capsule.pairing_code }
        capsule = nil
        log.info("util_auth", "设备配对码（8 位数字）", credential.pairing_code)
        return credential
    end
    return { prepare = prepare }
end

return util_auth
