"""Windows and Linux desktop services for the Blood event loop."""

from contextlib import suppress
import os
from pathlib import Path
import struct
import sys

REQUEST = struct.Struct("<IiII")
RESPONSE = struct.Struct("<qI")


def choose(mode):
    from tkinter import filedialog
    if mode == 1:
        return filedialog.askdirectory(title="Add folder", mustexist=True)
    if mode == 2:
        return filedialog.askopenfilename(
            title="Add subtitles", filetypes=[("Subtitles", "*.srt *.ass *.ssa *.vtt *.sub *.idx")])
    return filedialog.askopenfilename(
        title="Play video", filetypes=[
            ("Video", "*.mp4 *.mov *.mkv *.webm *.avi *.ts *.m2ts *.flv *.wmv *.ogv *.m4v *.mpg *.mpeg"),
            ("All files", "*")])


def poster(path, mode=0):
    ratio, mode = divmod(mode, 256)
    if mode > 5 or (ratio and (mode not in (2, 4) or not 500 <= ratio <= 8000)):
        return 0
    size = ((320, 480), (480, 270), (1200, 684), (128, 128), (1200, 600), (672, 216))[mode]
    from PIL import Image, ImageOps
    if not path.is_file() or path.stat().st_size > 32 * 1024 * 1024:
        return 0
    with Image.open(path) as image:
        if image.width * image.height > 32_000_000:
            return 0
        image.draft("RGB", size)
        if mode == 5:
            thumb = ImageOps.contain(ImageOps.exif_transpose(image), size)
            canvas = Image.new("RGBA", size)
            canvas.paste(thumb.convert("RGBA"), (0, size[1] - thumb.height))
            return canvas.tobytes()
        if ratio:
            source = ImageOps.exif_transpose(image)
            target = ratio / 1000
            w, h = min(source.width, source.height * target), min(source.height, source.width / target)
            x, y = (source.width - w) / 2, (source.height - h) / 2
            return source.resize(size, Image.Resampling.BICUBIC, box=(x, y, x+w, y+h)).convert("RGBA").tobytes()
        thumb = ImageOps.fit(ImageOps.exif_transpose(image), size)
        return thumb.convert("RGBA").tobytes()


def settings(mode, seed):
    from tkinter import filedialog, simpledialog, messagebox
    if mode == 2:
        return filedialog.asksaveasfilename(
            title="Export all profiles, folder paths and watch history",
            initialfile="LoomTV profiles.json", defaultextension=".json",
            filetypes=[("LoomTV profiles", "*.json")])
    if mode == 4:
        return filedialog.askopenfilename(
            title="Choose a trusted LoomTV Electron backup or profile export",
            filetypes=[("LoomTV backup", "*.sqlite *.sqlite3 *.db *.json")])
    if mode == 3:
        return filedialog.askopenfilename(title="Choose a trusted LoomTV backup",
                                          filetypes=[("LoomTV profiles", "*.json")])
    kind = "profile" if mode == 0 else "list"
    title = ("Rename " if seed else "New ") + kind
    value = (simpledialog.askstring(title, "Name", initialvalue=seed) or "").strip()
    if len(value) > 40 or any(not c.isprintable() for c in value):
        messagebox.showwarning(title, "Use a single line of up to 40 characters.")
        return ""
    return value


def handle(op, mode, a, b):
    if op == 1:
        return (choose(mode) or "").encode()
    if op == 2:
        return poster(Path(a.decode()), mode)
    if op == 3:
        return (settings(mode, a.decode()) or "").encode()
    if op == 4:
        from tkinter import messagebox
        return int(messagebox.askyesno(a.decode(), b.decode(), default="no"))
    if op == 5:
        from pin import pin
        return int(pin(mode))
    if 6 <= op <= 9:
        import metadata
        return metadata.handle(op, mode, a, b)
    if 10 <= op <= 17:
        import media
        return media.handle(op, mode, a, b)
    if 18 <= op <= 20:
        import detection
        return detection.handle(op, mode, a, b)
    if 21 <= op <= 30:
        import server
        return server.handle(op, mode, a, b)
    if op == 31:
        import webbrowser
        if not webbrowser.open("https://github.com/mallenkb/LoomTV/releases"):
            from tkinter import messagebox
            messagebox.showerror("LoomTV", "Could not open the releases page.")
        return 0
    if op == 39:
        from provider_key import configure
        return configure(a.decode(), mode)
    if 60 <= op <= 64:
        import vault
        return vault.handle(op, mode, a, b)
    if 32 <= op <= 38:
        import worker
        return worker.handle(op, mode, a, b)
    return -1


def serve(source, sink):
    while True:
        header = source.read(REQUEST.size)
        if len(header) != REQUEST.size:
            return
        op, mode, n, m = REQUEST.unpack(header)
        if max(n, m) > 16 * 1024 * 1024:
            return
        a, b = source.read(n), source.read(m)
        if len(a) != n or len(b) != m:
            return
        try:
            reply = handle(op, mode, a, b)
            data = reply if isinstance(reply, bytes) else b""
            status = int(reply) if isinstance(reply, int) else 0
            if len(data) > (64 if op == 34 else 4) * 1024 * 1024:
                status, data = -1, b""
        except Exception:
            # A failed dialog, image or service must not take down other services.
            status, data = -1, b""
        sink.write(RESPONSE.pack(status, len(data)))
        sink.write(data)
        sink.flush()


if __name__ == "__main__":
    if os.name == "nt":
        import msvcrt
        for stream in (sys.stdin, sys.stdout):
            msvcrt.setmode(stream.fileno(), os.O_BINARY)
    output = sys.stdout.buffer
    # Third-party text diagnostics must never enter the binary protocol.
    sys.stdout = sys.stderr
    try:
        with suppress(BrokenPipeError):
            serve(sys.stdin.buffer, output)
    finally:
        for module, stop in (("detection", 20), ("metadata", 9), ("media", 16), ("server", 30), ("worker", 37)):
            if module in sys.modules:
                with suppress(Exception):
                    handle(stop, 0, b"", b"")
