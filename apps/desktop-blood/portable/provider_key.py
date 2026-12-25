"""Keep provider tokens in a private settings file or OS credential store and the worker's stdin."""
import json
import os
from pathlib import Path
import re
import stat
from pin import _vault

_SERVICE = "org.loomtv.blood.metadata"
_NAMES = {"tmdb": "TMDB", "omdb": "OMDb", "tvdb": "TheTVDB", "mdblist": "MDBList", "fanart": "Fanart.tv"}


def _file_key(provider):
    if provider not in _NAMES:
        return None
    root = Path(os.getenv("XDG_STATE_HOME", ""))
    if not root.is_absolute():
        root = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData/Local") if os.name == "nt" else Path.home() / ".local/state"
    path = root / "loomtv-blood/.env"
    try:
        if os.name == "nt" and path.is_symlink():
            return None
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
        fd = os.open(path, flags)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not 0 < info.st_size <= 16384:
                return None
            if os.name != "nt" and (info.st_uid != os.geteuid() or info.st_mode & 0o077):
                return None
            data = os.read(fd, 16385)
        finally:
            os.close(fd)
        if len(data) != info.st_size:
            return None
        for line in data.decode("utf-8").splitlines():
            name, sep, value = line.partition("=")
            if sep and name.strip() == provider.upper() + "_API_KEY":
                value = value.strip()
                if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                    value = value[1:-1]
                return value if re.fullmatch(r"[a-zA-Z0-9._-]{1,2048}", value) else None
    except (OSError, UnicodeError):
        return None
    return None


def configure(provider, mode):
    if provider not in _NAMES or mode not in (0, 1, 2):
        return 0
    if _file_key(provider):
        return 4
    try:
        vault = _vault()
        if mode == 0:
            return int(bool(vault.get_password(_SERVICE, provider)))
        if mode == 2:
            vault.delete_password(_SERVICE, provider)
        else:
            from tkinter import simpledialog
            value = simpledialog.askstring(_NAMES[provider], "API key", show="*")
            if value is None:
                return 0
            if not re.fullmatch(r"[a-zA-Z0-9._-]{1,2048}", value.strip()):
                return 3
            vault.set_password(_SERVICE, provider, value.strip())
        return 1
    except Exception:
        return 0 if mode == 0 else 2


def inject(request, script):
    data = json.loads(request)
    if script == "lookup":
        data["keys"] = {}
        if data.get("online") is True:
            for service in _NAMES:
                try:
                    data["keys"][service] = _file_key(service) or _vault().get_password(_SERVICE, service) or ""
                except Exception:
                    data["keys"][service] = ""
        return json.dumps(data).encode()
    if script == "discover":
        # Only the fixed catalog hosts need this key. Add-on requests never get it.
        data.pop("tmdb", None)
        if data.get("cmd", data.get("do")) in ("browse", "options", "detail"):
            try:
                data["tmdb"] = _file_key("tmdb") or _vault().get_password(_SERVICE, "tmdb") or ""
            except Exception:
                data["tmdb"] = ""
        return json.dumps(data).encode()
    data.pop("api_key", None)
    provider = data.get("provider")
    if script in ("details", "enrich") and provider in _NAMES and ((provider in ('mdblist', 'fanart')) == (script == 'enrich')):
        try:
            data["api_key"] = _file_key(provider) or _vault().get_password(_SERVICE, provider) or ""
        except Exception:
            data["api_key"] = ""
    return json.dumps(data).encode()
