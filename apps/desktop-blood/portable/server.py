"""Portable server lifetime, HTTPS account sessions and profile-scoped catalog."""
from contextlib import suppress
import base64
import http.client
from http.cookies import SimpleCookie
import ipaddress
import json
import os
from pathlib import Path
import queue
import secrets
import shutil
import ssl
import subprocess
import sys
import threading
import time
from urllib.parse import quote, urlsplit
import webbrowser

APP = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parents[1]
ENTRY = APP / "Contents" / "Resources" / "Server" / "start.mjs"
DATA = Path(os.getenv("LOCALAPPDATA") or os.getenv("XDG_DATA_HOME") or Path.home() / ".local/share") / "LoomTV Blood" / "Server"
LOOPBACK = "127.0.0.1"
MAX = 4 * 1024 * 1024
_events = queue.Queue()
_service = None
_local = None
_state = 0
_host = LOOPBACK
_deadline = 0
_lock = None
_current = None
_epoch = 1
_snapshot = b""
_pending = False


def _root():
    try:
        return (DATA / "media-root").read_text(encoding="utf-8")
    except OSError:
        return ""


def _origin(text):
    if any(ord(c) <= 32 or ord(c) == 127 or c in "\\?#" for c in text):
        raise ValueError
    p = urlsplit(text)
    if (p.scheme != "https" or not p.hostname or p.username is not None or
            p.password is not None or p.port == 0 or p.path not in ("", "/")):
        raise ValueError
    return "https://" + p.netloc


def _attach(session):
    global _epoch, _current, _snapshot, _pending
    _current = session
    _epoch += 1
    _snapshot = b""
    _pending = False


def _dialog(session, callback):
    # Tk must run on the RPC thread, never the network thread.
    result = queue.Queue(maxsize=1)
    _events.put(("prompt", session, (callback, result)))
    while _current is session:
        try:
            value = result.get(timeout=.5)
            if value is None:
                break
            return value
        except queue.Empty:
            continue
    raise PermissionError


def _credentials(origin, create):
    from tkinter import simpledialog
    title = "Create server owner" if create else "Sign in to LoomTV"
    name = simpledialog.askstring(title, f"{origin}\nAccount name")
    if not name:
        return None
    password = simpledialog.askstring(title, f"{origin}\nPassword for {name}", show="*")
    if not password:
        return None
    if create and password != simpledialog.askstring(title, "Confirm password", show="*"):
        return None
    return name, password


def _setup_prompt(folder):
    from tkinter import messagebox
    detail = (f"Add this folder as a movie library and scan it?\n{folder}" if folder else
              "Finish setup with an empty library? You can add media folders in Manage server.")
    return messagebox.askyesno("Finish setup", detail + "\nMetadata lookup will stay off. Choose No to continue in Manage server.", default="no")


def _choose_profile(profiles):
    from tkinter import simpledialog
    options = "\n".join(f"{i + 1}. {item['name']}" for i, item in enumerate(profiles))
    i = 1 if len(profiles) == 1 else simpledialog.askinteger(
        "Select a profile", options + "\nEnter a profile number.", minvalue=1, maxvalue=len(profiles))
    if not i:
        return None
    item = profiles[i - 1]
    pin = simpledialog.askstring("LoomTV", "Profile PIN", show="*") if item.get("hasPin") else None
    if item.get("hasPin") and not pin:
        return None
    return item["id"], pin


class SyncFailure(Exception):
    """Numeric issue codes shared with scripts/server-sync.mjs and src/sync.blood."""

    def __init__(self, issue):
        super().__init__(issue)
        self.issue = issue


def _segment(value):
    if not value or value in (".", ".."):
        raise ValueError
    return quote(value, safe="")


class Session:
    def __init__(self, origin, local=None):
        self.origin = _origin(origin)
        self.local = local
        self.cookies = SimpleCookie()
        self.identity = None
        self.scope = ""
        self.context = ssl.create_default_context()
        if local:
            cert = ssl.DER_cert_to_PEM_cert(base64.b64decode(local["leaf"], validate=True))
            self.context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            self.context.load_verify_locations(cadata=cert)

    def call(self, route, method="GET", payload=None):
        if _current is not self:
            raise PermissionError
        host = urlsplit(self.origin)
        conn = http.client.HTTPSConnection(host.hostname, host.port or 443, context=self.context, timeout=12)
        try:
            conn.connect()
            if self.local and conn.sock.getpeercert(binary_form=True) != base64.b64decode(self.local["leaf"]):
                raise SyncFailure(8)
            headers = {"Origin": self.origin, "Accept": "application/json"}
            if self.cookies:
                headers["Cookie"] = "; ".join(f"{key}={c.value}" for key, c in self.cookies.items())
                token = self.cookies.get("__Host-loomtv_csrf")
                if method != "GET" and token:
                    headers["X-Loom-CSRF"] = token.value
            if payload is not None:
                headers["Content-Type"] = "application/json"
            if _current is not self:
                raise PermissionError
            conn.request(method, "/api/v1/" + route,
                         json.dumps(payload) if payload is not None else None, headers)
            response = conn.getresponse()
            if not 200 <= response.status < 300:
                if response.status == 401 and route == "auth/session":
                    raise SyncFailure(13)
                if response.status == 404 and method != "GET" and route.startswith("profiles/"):
                    raise SyncFailure(3)
                raise SyncFailure({401: 1, 403: 4, 404: 12, 409: 5, 426: 8, 429: 10}.get(response.status, 2))
            for name, value in response.getheaders():
                if name.lower() == "set-cookie":
                    self.cookies.load(value)
            limit = 16 * 1024 * 1024
            raw = response.read(limit + 1)
            if len(raw) > limit:
                raise SyncFailure(7)
            data = json.loads(raw)
            if not data.get("ok"):
                raise SyncFailure(12)
            return data["data"]
        finally:
            conn.close()

    def sign_in(self):
        state = self.call("setup/state")
        create = not state["ownerConfigured"]
        if create and not (self.local and self.local.get("claim")):
            raise SyncFailure(9)
        name, password = _dialog(self, lambda: _credentials(self.origin, create))
        if create:
            self.call("setup/owner", "POST", {"name": name, "password": password, "sessionMode": "cookie",
                                              "bootstrapSecret": self.local["claim"]})
            self.local.pop("claim", None)
            folder = _root()
            if _dialog(self, lambda: _setup_prompt(folder)):
                if folder:
                    self.call("setup/libraries", "POST", {"path": folder, "kind": "movies"})
                self.call("setup/metadata", "PUT", {"skip": True})
                self.call("setup/complete", "POST", {"returnTo": "app"})
        else:
            self.call("auth/session", "POST", {"username": name, "password": password, "sessionMode": "cookie"})
        profiles = self.call("profiles")["profiles"]
        if not profiles:
            raise SyncFailure(11)
        profile, pin = _dialog(self, lambda: _choose_profile(profiles))
        self.call("profiles/" + _segment(profile) + "/select", "POST", {"pin": pin} if pin else {})

    def selection(self):
        user = self.call("auth/me")["user"]["id"]
        choice = self.call("profiles/selection").get("selection")
        if not choice or choice.get("locked") or not choice.get("profileId"):
            raise PermissionError
        revision = choice.get("selectionRevision", choice.get("revision"))
        identity = user, choice["profileId"], revision
        if self.identity and identity != self.identity:
            raise SyncFailure(5)
        if not self.identity:
            self.identity = identity
            self.scope = secrets.token_hex(16)
        return identity[1]

    def sync(self, op, req):
        if not self.cookies:
            # A background refresh must never prompt for credentials.
            if op or req.get("scope"):
                raise PermissionError
            self.sign_in()
        profile = self.selection()
        prefix = "profiles/" + _segment(profile)
        if (op or req.get("scope")) and req.get("scope") != self.scope:
            raise SyncFailure(5)
        if op:
            item = _segment(req["id"])
            if op == 3 or (op == 5 and req.get("history")):
                self.call(prefix + "/progress/" + item, "PUT", {
                    "position": req["position"], "duration": req["duration"], "watched": req["completed"]})
            if op in (1, 2, 5):
                self.selection()
                kind = "watchlist" if op == 2 else "favorite"
                self.call(f"{prefix}/lists/{kind}/{item}", "PUT" if req["value"] else "DELETE")
            if op == 4:
                # Browser sign-in stays separate. Do not pass session tokens in a URL.
                webbrowser.open(self.origin + "/app/")
        items = self.call("library")["items"]
        lists = {(v["kind"], v["mediaId"]) for v in self.call(prefix + "/lists")["entries"]}
        history = self.call(prefix + "/progress")["progress"]
        label = next(v["name"] for v in self.call("profiles")["profiles"] if v["id"] == profile)
        self.selection()
        rows = []
        for item in items:
            key = item["id"]
            progress = history.get(key, {})
            info = [item.get("kind"), item.get("year")]
            if item.get("episodeNumber"):
                info.append(f"S{item.get('seasonNumber', 1)} E{item['episodeNumber']}")
            rows.append({"id": key, "title": item.get("title") or "Untitled",
                         "info": " · ".join(str(v) for v in info if v),
                         "available": bool(item.get("available")), "favorite": ("favorite", key) in lists,
                         "listed": ("watchlist", key) in lists, "completed": bool(progress.get("watched")),
                         "position": int(progress.get("position", 0)), "duration": int(progress.get("duration", 0))})
        return {"label": label, "scope": self.scope, "rows": rows}

    def work(self, op, req):
        issue = 0
        try:
            data = json.dumps(self.sync(op, req), ensure_ascii=False).encode()
            if len(data) > MAX:
                raise SyncFailure(7)
        except SyncFailure as failure:
            issue = failure.issue
        except PermissionError:
            issue = 1
        except ssl.SSLError:
            issue = 8
        except OSError:
            issue = 6
        except (ValueError, TypeError, KeyError, StopIteration):
            issue = 12
        except Exception:
            issue = 2
        if issue:
            # Clear expired sessions, but don't prompt for passwords again on
            # a temporary outage. Never forward private server response text.
            if issue in (1, 4, 5, 8, 13) or not self.identity:
                self.cookies.clear()
                self.identity = None
                self.scope = ""
            data = json.dumps({"issue": issue}).encode()
        _events.put(("snapshot", self, data))


def _lock_data():
    handle = (DATA / "host.lock").open("a+b")
    try:
        if os.name == "nt":
            import msvcrt
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        handle.close()
        return None
    return handle


def _read_ready(process):
    try:
        message = json.loads(process.stdout.readline(16384))
    except Exception:
        message = None
    _events.put(("ready", process, message))


def _start(share):
    global _state, _service, _host, _deadline, _lock
    if _service:
        return
    node = shutil.which("node", path=os.environ.get("PATH", ""))
    if not node or not ENTRY.is_file():
        _state = 5
        return
    host = LOOPBACK
    if share:
        from tkinter import messagebox, simpledialog
        host = simpledialog.askstring("Start on LAN", "Enter this computer's private Wi-Fi or Ethernet IPv4 address.")
        if not host:
            return
        try:
            addr = ipaddress.IPv4Address(host)
        except ValueError:
            _state = 8
            return
        if not any(addr in ipaddress.ip_network(net) for net in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")):
            _state = 8
            return
        if not messagebox.askyesno("Start on LAN", f"Share the sign-in page on {host} until the server stops? Only share on a network you trust.", default="no"):
            return
    DATA.mkdir(parents=True, mode=0o700, exist_ok=True)
    _lock = _lock_data()
    if _lock is None:
        _state = 6
        return
    env = {key: os.environ[key] for key in ("HOME", "USERPROFILE", "SYSTEMROOT", "LOCALAPPDATA", "TEMP", "TMP", "PATH") if key in os.environ}
    env["LOOMTV_BLOOD_DATA"] = str(DATA.resolve())
    try:
        _service = subprocess.Popen([node, str(ENTRY), _root(), host, "--portable"], cwd=DATA, env=env,
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except OSError:
        _lock.close()
        _lock = None
        _state = 4
        return
    _state, _host, _deadline = 1, host, time.monotonic() + 30
    threading.Thread(target=_read_ready, args=(_service,), daemon=True).start()


def _stop():
    global _state, _deadline
    if _service and _state != 3:
        if _current and _current.local:
            _attach(None)
        _state, _deadline = 3, time.monotonic() + 10
        with suppress(OSError):
            _service.stdin.close()


def _pump():
    global _service, _state, _local, _lock, _epoch, _snapshot, _pending
    while not _events.empty():
        event, owner, value = _events.get_nowait()
        if event == "ready" and owner is _service and _state == 1 and value:
            _local = value
            _local["origin"] = f"https://{_host}:{int(value['port'])}"
            _state = 2 if _host == LOOPBACK else 7
            _attach(Session(_local["origin"], _local))
        elif event == "snapshot" and owner is _current:
            _snapshot, _pending = value, False
            _epoch += 1
        elif event == "prompt" and owner is _current:
            callback, result = value
            try:
                result.put(callback())
            except Exception:
                result.put(None)
    if _service:
        code = _service.poll()
        if code is not None:
            if _current and _current.local:
                _attach(None)
            _state = {20: 8, 21: 9, 22: 10}.get(code, 0 if code == 0 and _state == 3 else 4)
            _service.stdout.close()
            _service.stdin.close()
            _lock.close()
            _service = _local = _lock = None
        elif _state in (1, 3) and time.monotonic() > _deadline:
            _service.kill()


def handle(op, mode, a, b):
    global _pending
    if op == 21:
        from tkinter import simpledialog
        return (simpledialog.askstring("Connect to LoomTV", "HTTPS server address") or "").strip().encode()
    if op == 22:
        try:
            _attach(Session(a.decode()))
        except (ValueError, UnicodeError):
            return 2
        webbrowser.open(_current.origin + "/app/")
        return 0
    if op == 23:
        _pump()
        return _state
    if op == 24:
        if mode in (1, 5):
            _start(mode == 5)
        elif mode == 2:
            _stop()
        elif _local and _state in (2, 7):
            if mode == 6:
                from tkinter import messagebox
                messagebox.showinfo("LoomTV", _local["origin"] + "\nSHA-256\n" + _local["fingerprint"])
            else:
                if not _current or _current.local is not _local:
                    _attach(Session(_local["origin"], _local))
                webbrowser.open(_local["origin"] + ("/admin/" if mode == 3 else "/app/"))
    elif op == 25:
        path = Path(a.decode())
        if path.is_absolute() and path.is_dir():
            DATA.mkdir(parents=True, mode=0o700, exist_ok=True)
            (DATA / "media-root").write_text(str(path), encoding="utf-8")
    elif op == 26:
        return (_local["origin"] if _state == 7 and _local else _root()).encode()
    elif op == 27:
        if mode == -1:
            _attach(None)
            return 1
        if _pending:
            return 2
        if not _current and _local and _state in (2, 7):
            _attach(Session(_local["origin"], _local))
        if not _current:
            return 0
        req = json.loads(a) if a else {}
        _pending = True
        threading.Thread(target=_current.work, args=(mode, req), daemon=True).start()
        return 1
    elif op == 28:
        return len(_snapshot) if mode < len(_snapshot) else _snapshot
    elif op == 29:
        _pump()
        return _epoch
    elif op == 30:
        _attach(None)
        _stop()
    return 0
