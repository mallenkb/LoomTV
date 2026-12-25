"""Linux/Windows host for the Blood media operations in portable/host.c."""
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

FEED_LIMIT = 4 * 1024 * 1024
TEXT_LIMIT = 8192
VIDEO = {".mp4", ".mkv", ".mov", ".webm", ".m4v", ".avi", ".ts"}
PHOTO = {".jpg", ".jpeg", ".heic", ".webp", ".tif", ".tiff", ".png", ".gif"}
_jobs = {}
_COVER_SLOTS = range(3, 7)
_cover_files = []


def _secure(address):
    if not address.startswith("https://") or len(address) > TEXT_LIMIT:
        return False
    if any(ord(c) <= 32 or ord(c) == 127 or c in "\\#" for c in address):
        return False
    try:
        parts = urlsplit(address)
        return bool(parts.hostname and parts.username is None and parts.password is None
                    and parts.port != 0)
    except ValueError:
        return False


class _Redirect(HTTPRedirectHandler):
    def __init__(self, poster=False):
        self.poster = poster

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if self.poster or not _secure(newurl):
            return None
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _prompt(mode):
    from tkinter import filedialog, simpledialog
    if mode == 8:
        text = filedialog.askopenfilename(
            title="Open XMLTV guide", filetypes=[("XMLTV files", "*.xml *.xmltv")])
    elif mode == 0:
        text = filedialog.askopenfilename(
            title="Open an M3U playlist", filetypes=[("Playlists", "*.m3u *.m3u8")])
    else:
        choices = {
            1: ("Open an M3U playlist", "Enter an HTTPS playlist address."),
            2: ("Play a stream", "Enter a direct HTTPS stream address."),
            3: ("Download a video", "Enter a direct HTTPS video address."),
            4: ("Open an add-on", "Enter a trusted https:// or stremio:// link ending in /manifest.json."),
            5: ("Search Cinemeta", "Which title should LoomTV send to Cinemeta?"),
            6: ("Search add-on", "Which title should LoomTV send to this catalog provider?"),
            7: ("Load XMLTV guide", "Enter an HTTPS XMLTV address."),
        }
        if mode not in choices:
            return b""
        text = (simpledialog.askstring(*choices[mode]) or "").strip()
        if mode in (5, 6):
            text = quote(text, safe="")
    result = text.encode("utf-8")
    return result if len(result) <= TEXT_LIMIT else b""


class _Transfer:
    def __init__(self, address, target, poster=False):
        self.poster = poster
        self.address = address
        self.target = target
        self.status = 0
        self.payload = b""
        self._lock = threading.Lock()
        self._cancelled = threading.Event()
        self._staging = None

    def cancel(self):
        self._cancelled.set()
        with self._lock:
            if self._staging:
                try:
                    os.unlink(self._staging)
                except OSError:
                    # Windows can delay deletion until the worker closes the file.
                    pass

    def _save(self, response, size):
        mime = response.headers.get_content_type()
        if mime.startswith(("text/", "image/")) or mime in ("application/json", "application/xml"):
            self.status = -1
            return
        with self._lock:
            if self._cancelled.is_set():
                return
            tmp = tempfile.NamedTemporaryFile(dir=self.target.parent, prefix=".loom-", suffix=".part", delete=False)
            self._staging = tmp.name
        try:
            received = 0
            with tmp:
                while not self._cancelled.is_set():
                    chunk = response.read(128 * 1024)
                    if not chunk:
                        break
                    tmp.write(chunk)
                    received += len(chunk)
                    if size > 0:
                        self.status = 2 + min(100, received * 100 // size)
            if received == 0 or (size > 0 and received != size):
                self.status = -1
                return
            with self._lock:
                if self._cancelled.is_set():
                    return
                # Both operations fail if another process created the destination.
                if os.name == "nt":
                    os.rename(tmp.name, self.target)
                else:
                    os.link(tmp.name, self.target)
                self.payload = str(self.target).encode("utf-8")
                self.status = 1
        finally:
            with self._lock:
                try:
                    os.unlink(tmp.name)
                except FileNotFoundError:
                    pass
                self._staging = None

    def run(self):
        try:
            opener = build_opener(ProxyHandler({}), _Redirect(self.poster))
            req = Request(self.address, headers={"Accept-Encoding": "identity"})
            with opener.open(req, timeout=30) as response:
                if self._cancelled.is_set():
                    return
                if response.status != 200 or not _secure(response.url):
                    self.status = -1
                    return
                total = int(response.headers.get("Content-Length", "0"))
                if self.poster and response.headers.get_content_type() not in (
                        "image/jpeg", "image/png", "image/webp", "image/avif"):
                    self.status = -1
                elif self.target:
                    self._save(response, total)
                elif total > FEED_LIMIT:
                    self.status = -2
                else:
                    data = response.read(FEED_LIMIT + 1)
                    if len(data) > FEED_LIMIT:
                        self.status = -2
                    elif not data or (total > 0 and len(data) != total):
                        self.status = -1
                    else:
                        self.payload = data
                        self.status = 1
        except Exception:
            # Don't print URLs, request parameters or local paths into the RPC pipe.
            self.status = -1


def _cancel(mode):
    if mode == 7:
        for slot in _COVER_SLOTS:
            _cancel(slot)
        while _cover_files:
            try:
                os.unlink(_cover_files.pop())
            except OSError:
                pass
        return
    job = _jobs.pop(mode, None)
    if job:
        job.cancel()


def shutdown():
    _cancel(0)
    _cancel(1)
    _cancel(7)


def _start(address, mode):
    if not _secure(address) or (mode not in (0, 1) and mode not in _COVER_SLOTS):
        return -1
    target = None
    if mode == 1:
        if 1 in _jobs:
            return -2
        from tkinter import filedialog
        suffix = Path(urlsplit(address).path).suffix.lower()
        if suffix not in VIDEO:
            suffix = ".mp4"
        chosen = filedialog.asksaveasfilename(
            title="Save video under a new name", initialfile="Video" + suffix,
            defaultextension=suffix, filetypes=[("Video", " ".join("*" + ext for ext in sorted(VIDEO)))])
        if not chosen:
            return 0
        target = Path(chosen)
        if (not target.is_absolute() or target.suffix.lower() not in VIDEO
                or len(chosen.encode("utf-8")) > TEXT_LIMIT or os.path.lexists(target)):
            return -3
    _cancel(mode)
    job = _Transfer(address, target, poster=mode in _COVER_SLOTS)
    _jobs[mode] = job
    threading.Thread(target=job.run, daemon=True, name="LoomTV media transfer").start()
    return 1


def _show(path, reveal):
    if not path.is_absolute() or not path.is_file():
        return
    if not reveal and path.suffix.lower() not in PHOTO:
        return
    if os.name == "nt":
        command = ["explorer.exe", "/select,", str(path)] if reveal else None
        if not command:
            os.startfile(str(path))
            return
    else:
        command = ["xdg-open", str(path.parent if reveal else path)]
    subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                     stderr=subprocess.DEVNULL, close_fds=True)


def handle(op, mode, a, b):
    """Return the integer status or bytes expected by the desktop RPC bridge."""
    if op == 10:
        return _prompt(mode)
    if op == 11:
        path = Path(a.decode("utf-8"))
        if not path.is_absolute() or path.suffix.lower() not in (".m3u", ".m3u8", ".xml", ".xmltv") or not path.is_file():
            return b""
        with path.open("rb") as source:
            data = source.read(FEED_LIMIT + 1)
        return data if len(data) <= FEED_LIMIT else b""
    if op == 12:
        return _start(a.decode("utf-8"), mode)
    if op == 13:
        if mode == 2:
            return int(time.time())
        job = _jobs.get(mode)
        return job.status if job else -1
    if op == 14:
        job = _jobs.pop(mode, None)
        if not job or job.status != 1:
            return b""
        if mode in _COVER_SLOTS:
            with tempfile.NamedTemporaryFile(prefix="loom-cover-", delete=False) as image:
                _cover_files.append(image.name)
                image.write(job.payload)
                return image.name.encode("utf-8")
        return job.payload
    if op == 15:
        _cancel(mode)
    elif op == 16:
        shutdown()
    elif op == 17:
        _show(Path(a.decode("utf-8")), mode)
    else:
        return -1
    return 0
