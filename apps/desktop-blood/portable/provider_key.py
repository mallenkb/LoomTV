"""Keep provider tokens in the OS credential store and the worker's stdin."""
import json
import re
from pin import _vault

_SERVICE = "org.loomtv.blood.metadata"
_NAMES = {"tmdb": "TMDB", "omdb": "OMDb", "tvdb": "TheTVDB", "mdblist": "MDBList", "fanart": "Fanart.tv"}


def configure(provider, mode):
    if provider not in _NAMES or mode not in (0, 1, 2):
        return 0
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
    data.pop("api_key", None)
    provider = data.get("provider")
    if provider in _NAMES and ((provider in ('mdblist', 'fanart')) == (script == 'enrich')):
        try:
            data["api_key"] = _vault().get_password(_SERVICE, provider) or ""
        except Exception:
            data["api_key"] = ""
    return json.dumps(data).encode()
