return {
    -- Copy to config.lua. Identical scripts/config may be used on every device: no per-device secrets here.
    -- The client ignores legacy device_auth.lua; its IMEI (preferred) or SN binds one local relay_auth capsule.
    -- First use calls fskv.init(): LuatOS may FORMAT THE FSKV PARTITION if mounting fails, including old data.
    -- Only that key's value is read/written. A nil read requires name-only iter/next to check it is absent.
    -- Missing/failed enumeration, an existing unreadable key or an invalid/mismatched capsule fails closed.
    -- Native next reports EOF and silent I/O failure as nil; that firmware limitation cannot be distinguished here.
    -- Never clear/erase KV or copy credentials to repair enrollment. Tokens are not rotated automatically.
    -- Only the 8-digit ASCII decimal pairing code is logged. Approve it; RAM events wait for approval + hello.
    -- Keep the primary address stable for existing FSKV credentials.
    SERVER_URL = "https://relay.example.com",
    -- Optional alternate entry for the same Worker and D1. Empty disables failover.
    WSS_FALLBACK_URL = "",
    -- A custom PUBLIC CA PEM must cover both entries. Empty uses the bundled roots.
    -- SERVER_CA_PEM = "",
    -- Optional APN for SIM 0 (IPv4, no username or password). Empty uses the modem's selection.
    APN = "",

    WSS_HEARTBEAT_SECONDS = 60,
    SMS_SEND_TIMEOUT_MS = 180000,
    COMMAND_DEDUP_SECONDS = 60 * 60,

    BOOT_NOTIFY = true,
    INCLUDE_STATUS = true,
    REPORT_INTERVAL = 6 * 60 * 60 * 1000,
    SNTP_INTERVAL = 6 * 60 * 60 * 1000,
    FLYMODE_INTERVAL = 0,
    LOCATION_INTERVAL = 0,
    TRAFFIC_INTERVAL = 0,
    QUERY_TRAFFIC_INTERVAL = 0,

    UART_ENABLED = false,
    ROLE = "MASTER",
    FALLBACK_LOCAL_NUMBER = "",
    PIN_CODE = "",
}
