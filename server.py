#!/usr/bin/env python3
"""
机械设计跨平台刷题软件 - 本地与局域网同步服务器
支持 Windows 电脑端 + 安卓 / 鸿蒙4及以下手机端通过局域网实时同步收藏夹、错题本与刷题进度。
零第三方依赖，仅使用 Python 标准库。
"""

import http.server
import json
import mimetypes
import os
import socket
import socketserver
import sys
import time
import urllib.parse
import urllib.request
import base64
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
WEB_DIR = BASE_DIR / "web"
DATA_DIR = BASE_DIR / "data"
SYNC_FILE = DATA_DIR / "sync_state.json"

DATA_DIR.mkdir(parents=True, exist_ok=True)


def get_lan_ips():
    """Return usable IPv4 LAN addresses sorted by preference."""
    ips = []
    # Primary outbound IP trick (doesn't send packets)
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.settimeout(0.5)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        if ip and not ip.startswith("127."):
            ips.append(ip)
    except Exception:
        pass
    # Fallback hostname lookup
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip and not ip.startswith("127.") and ip not in ips:
                ips.append(ip)
    except Exception:
        pass
    # Prefer 192.168.x.x / 10.x.x.x / 172.16-31.x.x over virtual adapters
    def score(ip):
        if ip.startswith("192.168."):
            return 0
        if ip.startswith("10."):
            return 1
        if ip.startswith("172."):
            return 2
        return 3
    ips.sort(key=score)
    return ips


def empty_state():
    return {
        "version": 1,
        "updatedAt": 0,
        "favorites": {},   # qid -> { active: bool, updatedAt: int }
        "wrongBook": {},   # qid -> { active: bool, count: int, lastWrong: int, updatedAt: int }
        "answered": {},    # qid -> { choice: str, correct: bool, updatedAt: int }
        "notes": {},       # qid -> { text: str, updatedAt: int }
        "examHistory": [], # [{ id, title, score, total, date, duration }]
        "settings": {},
    }


def load_state():
    if SYNC_FILE.exists():
        try:
            with open(SYNC_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
                base = empty_state()
                base.update(data)
                return base
        except Exception:
            pass
    return empty_state()


def save_state(state):
    tmp = SYNC_FILE.with_suffix(".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)
    os.replace(tmp, SYNC_FILE)


def merge_states(server_st, client_st):
    """Conflict-free per-item latest-timestamp merge."""
    merged = empty_state()

    def merge_map(key):
        s_map = server_st.get(key, {}) or {}
        c_map = client_st.get(key, {}) or {}
        out = {}
        for qid in set(s_map.keys()) | set(c_map.keys()):
            sv = s_map.get(qid)
            cv = c_map.get(qid)
            if sv and not cv:
                out[qid] = sv
            elif cv and not sv:
                out[qid] = cv
            else:
                st = sv.get("updatedAt", 0)
                ct = cv.get("updatedAt", 0)
                if ct >= st:
                    item = dict(cv)
                    if key == "wrongBook":
                        item["count"] = max(sv.get("count", 0), cv.get("count", 0))
                    out[qid] = item
                else:
                    item = dict(sv)
                    if key == "wrongBook":
                        item["count"] = max(sv.get("count", 0), cv.get("count", 0))
                    out[qid] = item
        return out

    merged["favorites"] = merge_map("favorites")
    merged["wrongBook"] = merge_map("wrongBook")
    merged["answered"] = merge_map("answered")
    merged["notes"] = merge_map("notes")

    # Merge exam history by id
    hist_map = {}
    for h in (server_st.get("examHistory") or []) + (client_st.get("examHistory") or []):
        hid = h.get("id") or f"{h.get('date', 0)}_{h.get('score', 0)}"
        hist_map[hid] = h
    merged["examHistory"] = sorted(
        hist_map.values(), key=lambda x: x.get("date", 0), reverse=True
    )[:50]

    # Merge settings (latest client wins for non-empty keys)
    s_set = dict(server_st.get("settings") or {})
    s_set.update(client_st.get("settings") or {})
    merged["settings"] = s_set
    merged["updatedAt"] = int(time.time() * 1000)
    return merged


class QuizRequestHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        if self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(204)
        self.end_headers()

    def send_json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_json_body(self):
        length = int(self.headers.get("Content-Length", "0") or "0")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        return json.loads(raw.decode("utf-8"))

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/info":
            port = self.server.server_address[1]
            ips = get_lan_ips()
            urls = [f"http://{ip}:{port}" for ip in ips]
            self.send_json({
                "ok": True,
                "port": port,
                "lanIps": ips,
                "lanUrls": urls,
                "primaryUrl": urls[0] if urls else f"http://127.0.0.1:{port}",
                "serverTime": int(time.time() * 1000),
            })
            return
        if parsed.path == "/api/sync":
            self.send_json({"ok": True, "state": load_state()})
            return
        return super().do_GET()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/sync":
            try:
                payload = self.read_json_body()
                client_state = payload.get("state", payload)
                server_state = load_state()
                merged = merge_states(server_state, client_state)
                save_state(merged)
                self.send_json({"ok": True, "state": merged})
            except Exception as e:
                self.send_json({"ok": False, "error": str(e)}, code=400)
            return

        if parsed.path == "/api/webdav-proxy":
            # Proxy WebDAV requests to avoid browser CORS restrictions (e.g. 坚果云)
            try:
                payload = self.read_json_body()
                url = payload["url"]
                method = payload.get("method", "GET").upper()
                if method not in ("GET", "PUT"):
                    raise ValueError("Unsupported method")
                user = payload.get("username", "")
                pwd = payload.get("password", "")
                data = payload.get("data")
                headers = {}
                if user or pwd:
                    token = base64.b64encode(f"{user}:{pwd}".encode("utf-8")).decode("ascii")
                    headers["Authorization"] = f"Basic {token}"
                body_bytes = None
                if method == "PUT" and data is not None:
                    body_bytes = json.dumps(data, ensure_ascii=False).encode("utf-8")
                    headers["Content-Type"] = "application/json; charset=utf-8"
                req = urllib.request.Request(url, data=body_bytes, headers=headers, method=method)
                try:
                    with urllib.request.urlopen(req, timeout=15) as resp:
                        raw = resp.read().decode("utf-8", errors="replace")
                        self.send_json({"ok": True, "status": resp.status, "body": raw})
                except urllib.error.HTTPError as he:
                    self.send_json({"ok": False, "status": he.code, "error": str(he)})
            except Exception as e:
                self.send_json({"ok": False, "error": str(e)}, code=400)
            return

        self.send_json({"ok": False, "error": "Not found"}, code=404)

    def log_message(self, format, *args):
        # Quiet clean logging
        pass


class ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    port = int(os.environ.get("QUIZ_PORT", "8765"))
    if len(sys.argv) > 1 and sys.argv[1].isdigit():
        port = int(sys.argv[1])

    # Auto-pick free port if default is busy
    for p in range(port, port + 20):
        try:
            httpd = ThreadingHTTPServer(("0.0.0.0", p), QuizRequestHandler)
            port = p
            break
        except OSError:
            continue
    else:
        print("无法绑定端口，请检查防火墙或占用进程。")
        sys.exit(1)

    ips = get_lan_ips()
    print("=" * 56)
    print("  机械设计跨平台刷题软件 - 本地同步服务已启动")
    print("=" * 56)
    print(f"  电脑访问地址:  http://127.0.0.1:{port}")
    for ip in ips:
        print(f"  手机扫码/访问: http://{ip}:{port}")
    print("  (手机与电脑连在同一 Wi-Fi 或手机热点下即可实时同步)")
    print("  按 Ctrl+C 可退出服务")
    print("=" * 56)
    sys.stdout.flush()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n服务已停止。")
        httpd.server_close()


if __name__ == "__main__":
    main()
