"""Build an allowlisted common LuatOS application package, never reading device credentials.

Run from the project root:
    python -I server/scripts/build-common-package.py --server-url https://relay.example.com
This packages Lua application files, not a modem/base-firmware binary, and never flashes hardware.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
from urllib.parse import urlsplit
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[2]
MODULES = (
    "main.lua", "lbsLoc.lua", "libnet.lua", "server_ca.lua", "util_auth.lua",
    "util_command.lua", "util_http.lua", "util_location.lua", "util_mobile.lua",
    "util_notify.lua", "util_sms.lua", "util_transport.lua", "util_ws.lua",
)


def server_base(value):
    if not value.isascii() or len(value) > 512 or re.search(r"[\s\x00-\x1f\x7f?#\\]", value):
        raise ValueError("Server URL must be a public HTTPS base without query, fragment or whitespace")
    parsed = urlsplit(value)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError("Server URL must be HTTPS with a hostname and no credentials")
    host = parsed.hostname.lower()
    if not re.fullmatch(r"[a-z0-9.-]+", host) or not re.search(r"[a-z]", host) or len(host) > 253:
        raise ValueError("Server URL must use a DNS hostname")
    port = parsed.port
    if port is not None and not 1 <= port <= 65535:
        raise ValueError("Invalid server port")
    suffix = f":{port}" if port is not None and port != 443 else ""
    return f"https://{host}{suffix}{parsed.path.rstrip('/')}"


def package_files(root, base, fallback=None, apn=None):
    if apn and not re.fullmatch(r"[A-Za-z0-9_.-]{1,100}", apn):
        raise ValueError("APN must be at most 100 ASCII characters drawn from letters, digits, periods, underscores and hyphens")
    device_dir = root / "device"
    files = {name: (device_dir / name).read_bytes() for name in MODULES}
    if fallback == base:
        fallback = None
    text = (root / "config.example.lua").read_bytes().decode("utf-8")
    settings = {
        'SERVER_URL = "https://relay.example.com"': f"SERVER_URL = {json.dumps(base)}",
        'WSS_FALLBACK_URL = ""': f"WSS_FALLBACK_URL = {json.dumps(fallback or '')}",
        'APN = ""': f"APN = {json.dumps(apn or '')}",
    }
    for marker, setting in settings.items():
        if text.count(marker) != 1:
            raise ValueError(f"Public config example must contain one placeholder for {marker.split(' = ', 1)[0]}")
        text = text.replace(marker, setting)
    files["config.lua"] = text.encode("utf-8")
    match = re.search(rb'^VERSION = "([0-9]+\.[0-9]+\.[0-9]+)"\r?$', files["main.lua"], re.M)
    if not match:
        raise ValueError("Application version is missing")
    version = match.group(1).decode()
    for name, source in files.items():
        if re.search(rb'''require\s*(?:\(\s*)?["']device_auth["']''', source):
            raise ValueError(f"Legacy device credential dependency: {name}")
    fallback_description = f"备用入口为 `{fallback}`。" if fallback else "备用入口未配置。"
    apn_description = f"此包为 SIM 0 配置 `{apn}`，使用 IPv4 和无认证。" if apn else "此包使用模组自动选择的 APN。"
    instructions = f"""# 通用设备应用包 {version}

此目录中的 14 个 Lua 文件供使用相同配置的设备烧录。
主入口及配对凭据归属为 `{base}`。{fallback_description}
{apn_description}
包中只包含公共配置，不包含 device_auth.lua、设备身份或预置 token。

## 烧录与批准
1. 在 Luatools 中选择完整的 14 个 `.lua` 文件，不选本说明或 manifest.json。
2. 使用与模组型号相匹配的 LuatOS 底层固件；本包不是底层固件二进制，未自动刷机。
3. 首次启动读取 IMEI（不可用时 SN），生成独立 token 和 8 位数字配对码。
4. 凭据写入本机 FSKV `relay_auth` 并读回验证后才请求认领；串口只显示配对码，不打印 token。
5. 打开管理台“设备 → 待批准设备认领”，核对硬件身份和现场配对码后批准。
6. 设备按退避策略重连，最长重试间隔约 5 分钟；批准前不发送业务事件、不接收短信命令。
7. 后续重启复用本机凭据，不需改写公共包或每台设备编辑认证文件。

## 重要边界
- FSKV 初始化挂载失败时可能格式化整个 KV 分区，包括旧数据；不是单键定向擦除。
- 应用不主动 clear/删除旧键；凭据损坏、身份或服务器地址不匹配、写回失败时闭锁，不自动换 token。
- 不要把一个模组的 FSKV 凭据复制给另一个模组；IMEI/SN 和配对码不是独立的安全认证证明。
- 事件队列、命令日志和未确认结果仍只在 RAM，断电丢失；认证 capsule 是唯一新增持久化例外。
- 立即读回不证明断电写入安全；目标固件的 FSKV、负证书拒绝和断电恢复仍需实机验收。
- 已记录硬件范围为 LuatOS-SoC_V2056_Air780EPM_106，其他 Air780 型号没有通用兼容承诺。
- 不控制应用 LED，保留 POWERKEY、网络状态与 WSS/短信业务。

manifest.json 记录文件 SHA-256；不包含或读取任何已有私有认证文件。
"""
    files["README.md"] = instructions.encode("utf-8")
    manifest = {
        "application_version": version,
        "package_type": "common-luatos-application-source",
        "server_url": base,
        "wss_fallback_url": fallback,
        "apn": apn or None,
        "lua_file_count": 14,
        "credentials_in_package": False,
        "hardware_flashed": False,
        "files": {name: hashlib.sha256(content).hexdigest() for name, content in sorted(files.items())},
    }
    files["manifest.json"] = (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    return version, files


def build(root, output, base, fallback=None, apn=None):
    version, files = package_files(root, base, fallback, apn)
    name = f"air780-sms-relay-common-{version}"
    directory, archive = output / name, output / f"{name}.zip"
    if directory.exists() or archive.exists():
        raise FileExistsError("Release target already exists; inspect it and choose a new output directory")
    output.mkdir(parents=True, exist_ok=True)
    directory.mkdir()
    for filename, content in files.items():
        (directory / filename).write_bytes(content)
    with ZipFile(archive, "x", compression=ZIP_DEFLATED) as package:
        for filename, content in sorted(files.items()):
            info = ZipInfo(f"{name}/{filename}", date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            package.writestr(info, content)
    with ZipFile(archive) as package:
        expected = {f"{name}/{filename}" for filename in files}
        if set(package.namelist()) != expected or package.testzip() is not None:
            raise ValueError("Archive membership or CRC verification failed")
        for filename, content in files.items():
            if package.read(f"{name}/{filename}") != content or (directory / filename).read_bytes() != content:
                raise ValueError(f"Release readback mismatch: {filename}")
    return directory, archive


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server-url", required=True, help="Primary public HTTPS service base and credential scope")
    parser.add_argument("--fallback-url", help="Alternate public HTTPS entry for the same Worker and D1")
    parser.add_argument("--apn", help="Optional SIM 0 APN using IPv4 and no authentication")
    parser.add_argument("--output", type=Path, default=ROOT / "releases", help="New release parent directory")
    args = parser.parse_args()
    base = server_base(args.server_url)
    fallback = server_base(args.fallback_url) if args.fallback_url else None
    directory, archive = build(ROOT, args.output.resolve(), base, fallback, args.apn)
    print(f"Directory: {directory}")
    print(f"Archive: {archive}")
    print(f"Lua files: 14; no existing device credential file was read")
    print(f"ZIP SHA-256: {hashlib.sha256(archive.read_bytes()).hexdigest()}")


if __name__ == "__main__":
    main()
