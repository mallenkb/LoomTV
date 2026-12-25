"""Live TV and add-on addresses, and their pictures. Mirrors native/vault.m."""
import json
import os
from pathlib import Path

_SERVICE = "org.loomtv.blood.media"
_ACCOUNT = "sources"
# Windows limits one credential to 2560 bytes of UTF-16 text.
_PIECE = 640


def _store():
    from pin import _vault
    vault = _vault()
    if vault is None or not vault.priority:
        raise OSError("No system credential store")
    return vault


def _read(vault):
    head = vault.get_password(_SERVICE, _ACCOUNT)
    if head is None:
        return None, None
    info = json.loads(head)
    if not isinstance(info, dict) or type(info.get("run")) is not int or type(info.get("count")) is not int or not (
        0 <= info["run"] < 1000 and 0 < info["count"] <= 512
    ):
        raise OSError("Invalid credential index")
    pieces = [vault.get_password(_SERVICE, f"{_ACCOUNT}-{info['run']}-{i}") for i in range(info["count"])]
    if any(piece is None for piece in pieces):
        raise OSError("Incomplete credential")
    return info, "".join(pieces)


def _write(vault, text):
    before = _read(vault)[0]
    run = (before["run"] + 1) % 1000 if before else 0
    # Windows limits UTF-16 bytes. Non-BMP characters need two units.
    pieces = [text[i:i + _PIECE] for i in range(0, len(text), _PIECE)]
    for i, piece in enumerate(pieces):
        vault.set_password(_SERVICE, f"{_ACCOUNT}-{run}-{i}", piece)
    # The new pieces only count once the header names them.
    vault.set_password(_SERVICE, _ACCOUNT, json.dumps({"run": run, "count": len(pieces)}))
    for i in range(before["count"] if before else 0):
        try:
            vault.delete_password(_SERVICE, f"{_ACCOUNT}-{before['run']}-{i}")
        except Exception:
            # The new header is committed. A cleanup failure cannot undo it.
            continue
    return 1


def _picture(path, width, height, fill):
    from PIL import Image, ImageOps
    # Pillow has no SVG support, so buttons fall back to their label.
    if path.is_absolute() is False or not path.is_file() or path.stat().st_size > 8 * 1024 * 1024:
        return 0
    with Image.open(path) as image:
        if image.width * image.height > 32_000_000:
            return 0
        picture = image.convert("RGBA")
        fit = ImageOps.fit if fill else ImageOps.pad
        # The app expects premultiplied alpha, as Core Graphics produces.
        return fit(picture, (width, height)).convert("RGBa").tobytes()


def handle(op, mode, a, b):
    if op == 60:
        text = _read(_store())[1]
        return text.encode() if text else 0
    if op == 61:
        return _write(_store(), a.decode()) if a else 0
    if op == 63:
        if a.startswith(b"<"):
            return 0
        return _picture(Path(a.decode()), mode >> 14, mode >> 1 & 0x1FFF, mode & 1)
    if op == 64 and 0 < mode <= 64:
        return os.urandom(mode)
    return -1
