#!/usr/bin/env python3
"""星歷儀表板的本機資料服務。

為什麼需要一支 server，而不是讓網頁自己用 localStorage：

1. **localStorage 會消失。** 清一次瀏覽器快取，記帳資料就沒了。
   備忘錄丟了還能重寫，帳目丟了是真的回不來。
2. **檔案才能被別的東西讀。** 資料存成 JSON 放在家目錄，別的工具
   （例如 Claude Code）就能直接讀寫——「幫我記一筆早餐 65」
   「這個月餐費多少」才做得到。鎖在瀏覽器裡的資料誰都碰不到，
   那就只是個比較漂亮的記事本。
3. **備份就是複製檔案。**

## 安全

記帳和備忘是私人的東西，所以：

- **預設只綁 127.0.0.1**，不對外開。要在手機上看，用 `--host` 指定一個
  私有網路（例如 Tailscale）的位址——那種介面只有同一個網路內看得到。
- 資料檔權限 600。同一台機器上的其他帳號也不該讀得到。
- 檔名走白名單，不接受路徑——`../` 這種東西連進得來的機會都不給。

## 存檔

先寫暫存檔再 rename。中途斷電的話，舊檔還是完整的舊檔，
不會變成寫到一半的壞 JSON。每次覆蓋前留一份備份，保留最近 20 份。
"""

from __future__ import annotations

import argparse
import hashlib
import http.server
import ipaddress
import json
import os
import re
import shutil
import socketserver
import subprocess
import sys
import threading
import time
import urllib.parse
from pathlib import Path

# 資料放家目錄，**刻意不在專案資料夾裡**。
# 這個專案要放上作品集，資料夾不在 repo 底下就不可能被 commit 上去。
# 可以用環境變數指到別的地方——測試要在乾淨的空資料上跑，
# 不能拿真的帳目當試驗場。平常不設就是家目錄那份。
DATA_DIR = Path(os.environ.get("STARCAL_DATA_DIR") or (Path.home() / "星歷資料"))
BACKUP_DIR = DATA_DIR / "備份"
WEB_DIR = Path(__file__).resolve().parent

# 白名單。前端只認得這幾份，多的不給。
FILES = {
    "記帳": "記帳.json",
    "待辦": "待辦.json",
    "行事曆": "行事曆.json",
    "備忘": "備忘.json",
    "便利貼": "便利貼.json",
    "課表": "課表.json",
    "倒數": "倒數.json",
    "設定": "設定.json",
    "小克": "小克.json",
    "單字": "單字.json",
}

# 一份資料還不存在時的起始形狀。
# 空字典也可以，但那樣前端每個地方都要寫 `?? []`，很容易漏掉一個就爆掉。
EMPTY = {
    "記帳": {
        "accounts": [],
        "transactions": [],
        "subscriptions": [],
        "budgets": [],
        # 總預算（一個月總共可以花多少）跟分類預算分開放
        "totalBudgets": [],
        # 每天的預算是另一件事，不是月預算除以天數
        "dailyBudgets": [],
        "dailyTotal": None,
        "categories": {"expense": [], "income": []},
    },
    "待辦": {"items": []},
    "行事曆": {"events": []},
    "備忘": {"items": []},
    "便利貼": {"notes": []},
    # 課表可以有好幾份（這學期、下學期、打工班表），active 說現在用哪一份
    "課表": {"active": None, "periods": [], "sets": []},
    # 倒數的日子（寒假、期中考、國定假日）。一筆是 title + date，
    # 可以加 endDate 變成一段期間，yearly 表示每年重複。
    "倒數": {"items": []},
    "設定": {"accent": None, "labels": [], "labelsSeeded": False,
             "overviewOrder": [], "overviewOff": None, "weatherPlace": None},
    # 小克的額度。這份**不是使用者寫的**，是本機的背景腳本產的，
    # 前端唯讀。空的形狀要有 limits，不然畫面每個地方都得寫 `?? []`。
    "小克": {"limits": [], "fetchedAt": None, "problem": None},
    # 背單字（js/words.js）：items 是自己加的，progress 是內建句子的熟練度
    "單字": {"items": [], "progress": {}},
}

MAX_BODY = 8 * 1024 * 1024      # 8MB。正常資料離這個很遠，這是防呆不是設計目標
KEEP_BACKUPS = 20

# 前端拿來判斷「程式換了沒」的檔案。
# 只看程式，不看資料——資料本來就一直在變，跟著它一起變的話會一直說有新版。
WEB_FILES = ("index.html", "site.webmanifest")
WEB_DIRS = ("js", "css")


def web_version() -> str:
    """程式檔的指紋。任何一支改了，這個字串就會變。

    用 mtime 和大小，不讀內容——這是本機 server，檔案十幾支，
    但沒必要為了一個「換了沒」把每支都讀進來算雜湊。
    改了內容而大小和 mtime 都不變的情況不存在（存檔就會動到 mtime）。
    """
    parts = []
    paths = [WEB_DIR / f for f in WEB_FILES]
    for d in WEB_DIRS:
        folder = WEB_DIR / d
        if folder.is_dir():
            paths += sorted(folder.iterdir())
    for p in paths:
        try:
            st = p.stat()
        except OSError:
            continue
        parts.append(f"{p.name}:{st.st_mtime_ns}:{st.st_size}")
    return hashlib.sha1("|".join(parts).encode("utf-8")).hexdigest()[:12]


def ensure_dirs() -> None:
    DATA_DIR.mkdir(mode=0o700, exist_ok=True)
    BACKUP_DIR.mkdir(mode=0o700, exist_ok=True)
    # 資料夾可能是舊版建的，權限補一次
    os.chmod(DATA_DIR, 0o700)
    os.chmod(BACKUP_DIR, 0o700)


def stamp(name: str) -> str:
    """這份資料現在是哪一版。

    給「有沒有被別人改過」用的，不是雜湊——mtime 加大小就夠了，
    而且不用把整個檔案讀進來。檔案不存在時是固定值，
    這樣「還沒有這份」也是一種可以比對的狀態。
    """
    path = DATA_DIR / FILES[name]
    try:
        st = path.stat()
        return f"{st.st_mtime_ns:x}-{st.st_size:x}"
    except OSError:
        return "0-0"


def load(name: str) -> dict:
    path = DATA_DIR / FILES[name]
    if not path.exists():
        return json.loads(json.dumps(EMPTY[name]))    # 深拷貝，別讓呼叫端改到樣板
    try:
        with path.open(encoding="utf-8") as f:
            return json.load(f)
    except (json.JSONDecodeError, OSError) as e:
        # **壞掉的檔案不要當成空的回去。** 回空的話前端會顯示「你沒有任何帳目」，
        # 然後下一次存檔就把壞檔覆蓋成真的空檔，資料就真的沒了。
        raise RuntimeError(f"{path.name} 讀不出來：{e}") from e


def save(name: str, payload: dict) -> None:
    path = DATA_DIR / FILES[name]

    if path.exists():
        stamp = time.strftime("%Y%m%d-%H%M%S")
        shutil.copy2(path, BACKUP_DIR / f"{path.stem}-{stamp}.json")
        rotate_backups(path.stem)

    tmp = path.with_suffix(".json.tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=1)
        f.flush()
        os.fsync(f.fileno())        # rename 之前先確定內容真的落地了
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)           # 同一個檔案系統上，這一步是原子的


# ── 備忘的照片 ───────────────────────────────────────
#
# 照片不塞進 備忘.json：手機一張好幾 MB，塞進去的話每改一個字都要整包送、
# 每次存檔還要多留一份備份。所以照片各自一個檔，備忘裡只寫 ![](圖:檔名)。
#
# **檔名就是內容的雜湊。** 前端送什麼，這裡算 sha1 當檔名——
# 同一張傳兩次只會有一份，而且檔名不是前端給的，`../` 這種東西進不來。
# 照片不刪：備忘刪掉了，圖還在資料夾裡。寧可多佔一點空間，
# 也不要因為「這張好像沒人用了」而刪掉某一則還在用的圖。

IMAGE_DIR = DATA_DIR / "備忘圖"
IMAGE_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}
IMAGE_NAME = re.compile(r"^[0-9a-f]{16}\.(?:jpg|png|webp)$")
MAX_IMAGE = 12 * 1024 * 1024
ICON_NAME = re.compile(r"^[a-z0-9-]+\.png$")


def save_image(raw: bytes, ctype: str) -> str:
    ext = IMAGE_TYPES[ctype]
    name = hashlib.sha1(raw).hexdigest()[:16] + ext
    IMAGE_DIR.mkdir(mode=0o700, exist_ok=True)
    path = IMAGE_DIR / name
    if not path.exists():
        tmp = path.with_suffix(ext + ".tmp")
        with tmp.open("wb") as f:
            f.write(raw)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    return name


def rotate_backups(stem: str) -> None:
    backups = sorted(BACKUP_DIR.glob(f"{stem}-*.json"))
    for old in backups[:-KEEP_BACKUPS]:
        old.unlink(missing_ok=True)


def load_ext():
    """這台機器自己的擴充：~/.config/starcal/server_ext.py（不在 repo 裡）。

    有些端點只對自己這台有意義（例如給自己手機、手錶用的小工具），不該放進公開的程式碼。
    那支檔案裡放兩張表 GET／POST：網址 /api/<鍵> → 函式(handler, name)。
    沒有那支檔、或載入失敗，就當沒有——主程式照常跑。
    """
    path = Path.home() / ".config" / "starcal" / "server_ext.py"
    if not path.exists():
        return {}, {}
    try:
        import importlib.util
        spec = importlib.util.spec_from_file_location("starcal_server_ext", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return dict(getattr(mod, "GET", {})), dict(getattr(mod, "POST", {}))
    except Exception as e:
        print(f"本機擴充載入失敗，略過：{e}", file=sys.stderr)
        return {}, {}


EXT_GET, EXT_POST = load_ext()


class Handler(http.server.SimpleHTTPRequestHandler):

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    # 預設那行 log 太吵，只留錯誤
    def log_message(self, fmt, *args):
        pass

    def log_error(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    # ── 回應工具 ─────────────────────────────────────────

    def send_json(self, obj, status=200, headers=None):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def query(self, key: str) -> str | None:
        parts = urllib.parse.urlsplit(self.path)
        return urllib.parse.parse_qs(parts.query).get(key, [None])[0]

    def send_image(self, name: str):
        if not IMAGE_NAME.match(name):
            return self.send_json({"error": "沒有這張圖"}, 404)
        path = IMAGE_DIR / name
        try:
            raw = path.read_bytes()
        except OSError:
            return self.send_json({"error": "沒有這張圖"}, 404)
        ctype = {v: k for k, v in IMAGE_TYPES.items()}[path.suffix]
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(raw)))
        # 檔名是內容雜湊，同一個名字永遠是同一張圖，可以放心快取
        self._cache_forever = True
        self.end_headers()
        self.wfile.write(raw)

    def receive_image(self):
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip()
        if ctype not in IMAGE_TYPES:
            return self.send_json({"error": f"不收這種檔案：{ctype or '沒說是什麼'}"}, 415)
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return self.send_json({"error": "Content-Length 不是數字"}, 400)
        if length <= 0:
            return self.send_json({"error": "沒有內容"}, 400)
        if length > MAX_IMAGE:
            return self.send_json({"error": "照片太大"}, 413)
        raw = self.rfile.read(length)
        try:
            name = save_image(raw, ctype)
        except OSError as e:
            return self.send_json({"error": f"寫不進去：{e}"}, 500)
        return self.send_json({"ok": True, "name": name})

    def end_headers(self):
        # **每一個回應都不給快取。**
        #
        # 資料不給快取的理由很明顯：改完重整看到舊的，會以為存檔失敗。
        # 但**靜態檔也一樣重要**——這是本機開發用的 server，改完 JS 之後
        # 重整就該看到新的。只送 Last-Modified 的話瀏覽器會啟發式快取，
        # 於是「我明明修好了她卻說沒看到」，而且要記得按 Cmd+Shift+R 才行。
        # 本機讀檔的成本可以忽略，不值得為它換來這種誤會。
        # 同一條連線會被重複用來處理好幾個請求，旗標用完就收回來
        if getattr(self, "_cache_forever", False):
            self._cache_forever = False
            self.send_header("Cache-Control", "private, max-age=31536000, immutable")
        else:
            self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def own_icon(self):
        """自己的主畫面圖示。

        repo 裡的 icons/ 是給大家的原版；~/星歷資料/圖示/ 裡有同名檔的話，
        這台 server 就改送那張。換圖示只動資料夾，不動程式，也不會被 commit 上去。
        """
        path = urllib.parse.urlsplit(self.path).path
        if not path.startswith("/icons/"):
            return None
        fname = path[len("/icons/"):]
        if not ICON_NAME.match(fname):
            return None
        own = DATA_DIR / "圖示" / fname
        try:
            raw = own.read_bytes()
        except OSError:
            return None
        self.send_response(200)
        self.send_header("Content-Type", "image/png")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)
        return True

    def api_name(self) -> str | None:
        if not self.path.startswith("/api/"):
            return None
        raw = self.path[len("/api/"):].split("?")[0].strip("/")
        # 檔名是中文，瀏覽器送出來一定是 percent-encoded 的
        name = urllib.parse.unquote(raw)
        return name or None

    # ── 路由 ────────────────────────────────────────────

    def do_GET(self):
        name = self.api_name()
        if name is None:
            own = self.own_icon()
            if own is not None:
                return own
            return super().do_GET()

        if name == "ping":
            # 前端靠這個判斷「我現在是連著本機資料，還是在展示模式」
            return self.send_json({"ok": True, "dir": str(DATA_DIR)})

        if name == "資料版本":
            # 頁面開著的時候，資料可能被別的地方改掉（手機同步、或直接動檔案）。
            # 前端回到這個分頁時打一次，就知道自己手上那份是不是舊的。
            return self.send_json({n: stamp(n) for n in FILES})

        if name == "版本":
            # 加到主畫面的全螢幕模式沒有網址列也沒有重整鍵，
            # 所以前端要自己問「程式換了沒」。見 js/update.js。
            return self.send_json({"version": web_version()})

        if name.startswith("備忘圖/"):
            return self.send_image(name[len("備忘圖/"):])

        if name in EXT_GET:
            return EXT_GET[name](self, name)

        if name not in FILES:
            return self.send_json({"error": f"沒有這份資料：{name}"}, 404)

        try:
            return self.send_json(load(name), headers={"X-Star-Version": stamp(name)})
        except RuntimeError as e:
            return self.send_json({"error": str(e)}, 500)

    def do_PUT(self):
        name = self.api_name()
        if name not in FILES:
            return self.send_json({"error": f"沒有這份資料：{name}"}, 404)

        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return self.send_json({"error": "Content-Length 不是數字"}, 400)

        if length <= 0:
            return self.send_json({"error": "沒有內容"}, 400)
        if length > MAX_BODY:
            return self.send_json({"error": "資料太大"}, 413)

        # **這一份是根據哪一版改的。**
        #
        # 頁面開著的時候，Mac 上那份可能已經被別的地方改了（手機同步過來、
        # 或者直接動檔案）。前端手上的是舊的，一存就把新的蓋掉——而且是靜靜地蓋掉，
        # 事後完全看不出來發生過什麼。2026-09-05 就差一點這樣弄丟九筆帳。
        #
        # 帶 base 的請求對不上就擋下來，讓前端講出來。
        # **用 query 參數不用自訂 header**：關分頁時走的是 sendBeacon，
        # 那個設不了 header，但網址帶得動。
        base = self.query("base")
        if base and base != stamp(name):
            return self.send_json(
                {"error": "電腦上的這份資料在別的地方被改過了，先重新載入再存。",
                 "conflict": True, "version": stamp(name)}, 409)

        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError) as e:
            # **存不進去要講出來。** 前端會把錯誤顯示在畫面上，
            # 靜靜失敗的話，人會以為存好了。
            return self.send_json({"error": f"這不是合法的 JSON：{e}"}, 400)

        if not isinstance(payload, dict):
            return self.send_json({"error": "最外層必須是物件"}, 400)

        try:
            save(name, payload)
        except OSError as e:
            return self.send_json({"error": f"寫不進去：{e}"}, 500)

        return self.send_json({"ok": True, "version": stamp(name)})

    # 關分頁時前端用 navigator.sendBeacon 把還沒寫的資料送出來——
    # 那時候 fetch 會被瀏覽器砍掉，beacon 才送得到。
    # 而 sendBeacon 一定是 POST，所以這裡接同一條路。
    # 本機擴充（見 load_ext）登記的 POST 先問它們。
    def do_POST(self):
        name = self.api_name()
        if name == "備忘圖":
            return self.receive_image()
        if name in EXT_POST:
            return EXT_POST[name](self, name)
        return self.do_PUT()


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


# Tailscale 用的是 CGNAT 那一段（100.64.0.0/10），介面是 utun / tailscale。
# **兩個條件都要對**：光看 100.x 不夠，有些電信的 CGNAT 也長這樣。
TAILNET = ipaddress.ip_network("100.64.0.0/10")


def tailscale_addresses() -> list:
    """這台在 Tailscale 上的位址。找不到就回空的。

    不依賴 tailscale 這支 CLI 在 PATH 裡（macOS 上它裝在 App 包裡面）。
    直接讀網路介面：macOS 用 ifconfig，Linux 用 ip。
    """
    for cmd in (["ifconfig", "-a"], ["ip", "-o", "addr"]):
        try:
            out = subprocess.run(cmd, capture_output=True, text=True,
                                 timeout=5).stdout
        except Exception:
            continue
        if not out:
            continue
        found, iface = [], ""
        for line in out.splitlines():
            head = re.match(r"^(\S+?):", line)
            if head:
                iface = head.group(1)
            # ip -o addr 的格式是 "3: utun4    inet 100.x.y.z/32 ..."
            named = re.match(r"^\d+:\s+(\S+)\s", line)
            if named:
                iface = named.group(1)
            if not iface.startswith(("utun", "tailscale")):
                continue
            m = re.search(r"\binet (\d+\.\d+\.\d+\.\d+)", line)
            if not m:
                continue
            try:
                addr = ipaddress.ip_address(m.group(1))
            except ValueError:
                continue
            if addr in TAILNET and str(addr) not in found:
                found.append(str(addr))
        if found:
            return found
    return []


def main() -> int:
    parser = argparse.ArgumentParser(description="星歷儀表板的本機資料服務")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument(
        "--host", nargs="+", default=["127.0.0.1"],
        help="要聽哪幾個位址，預設只有本機。可以給好幾個。"
             "**不要填 0.0.0.0**——那會把資料開放給整個網路。")
    parser.add_argument(
        "--tailscale", action="store_true",
        help="連這台在 Tailscale 上的位址也一起聽，手機和平板才連得到。"
             "本機那個照樣留著，所以電腦上的捷徑不會壞。")
    args = parser.parse_args()

    hosts = list(dict.fromkeys(args.host))       # 去掉重複，順序不動

    for h in hosts:
        if h in ("0.0.0.0", "::"):
            print("拒絕綁 0.0.0.0——那等於把記帳和備忘開放給整個網路。",
                  file=sys.stderr)
            print("要在別的裝置上看的話，用 --tailscale，或填一個私有網路的位址。",
                  file=sys.stderr)
            return 2

    if args.tailscale:
        found = tailscale_addresses()
        if found:
            hosts += [h for h in found if h not in hosts]
        else:
            # **講出來，不要默默地只聽本機。**「手機打不開」的時候，
            # 從畫面上看不出是沒開還是連不到。
            print("找不到 Tailscale 的位址（沒裝、沒登入、或還沒連上）。"
                  "這一次只聽本機。", file=sys.stderr)

    ensure_dirs()

    servers = []
    try:
        for h in hosts:
            try:
                servers.append(Server((h, args.port), Handler))
            except OSError as e:
                # 一個位址綁不起來不該讓整支活不了——本機那個能用就先用著
                print(f"綁不上 {h}:{args.port}（{e}）", file=sys.stderr)
        if not servers:
            print("一個位址都綁不起來。", file=sys.stderr)
            return 2

        print(f"資料放在　　{DATA_DIR}")
        for srv in servers:
            print(f"星歷儀表板　http://{srv.server_address[0]}:{args.port}")
        print("停止：Ctrl+C（注音模式下用 Escape）")

        # 每個位址一條執行緒，最後一個留在主執行緒上跑，Ctrl+C 才收得到
        for srv in servers[:-1]:
            threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            servers[-1].serve_forever()
        except KeyboardInterrupt:
            print("\n停了。")
    finally:
        for srv in servers:
            srv.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
