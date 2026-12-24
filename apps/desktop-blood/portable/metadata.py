"""Windows and Linux library actions. All edits are persisted by the Blood client."""
import ctypes
import datetime
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import threading
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, build_opener


def _visible(path):
    return not path.name.startswith(".") and not path.is_symlink() and not getattr(path, "is_junction", lambda: False)()


def _snapshot(roots, stop):
    # Directory revisions cover creates, removals and renames. Track the
    # artwork revision too, since a poster can be replaced in place.
    seen = {}
    pending = list(roots)
    while pending and not stop.is_set():
        folder = pending.pop()
        if folder in seen:
            continue
        try:
            seen[folder] = folder.stat().st_mtime_ns
            with os.scandir(folder) as entries:
                for entry in entries:
                    if stop.is_set():
                        break
                    if entry.name.startswith(".") or entry.is_symlink():
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        path = Path(entry.path)
                        if _visible(path):
                            pending.append(path)
                    elif entry.name.lower().endswith((".jpg", ".jpeg", ".png", ".webp")):
                        seen[entry.path] = entry.stat(follow_symlinks=False).st_mtime_ns
        except OSError:
            seen[folder] = None
    return seen


class _Watch:
    def __init__(self, roots):
        self.stop = threading.Event()
        self.pending = threading.Event()
        threading.Thread(target=self.run, args=(roots,), daemon=True).start()

    def run(self, roots):
        previous = _snapshot(roots, self.stop)
        while not self.stop.wait(5):
            current = _snapshot(roots, self.stop)
            if previous != current:
                self.pending.set()
            previous = current


_watcher = None


def _in_library(folder, roots):
    return any(folder.is_relative_to(root) and
               all(not p.startswith('.') for p in folder.relative_to(root).parts) for root in roots)


def _exclusive_move(src, dst, before):
    current = src.lstat()
    if not stat.S_ISREG(current.st_mode) or not os.path.samestat(before, current):
        raise OSError("Source changed")
    if os.name == 'nt':
        # Windows os.rename never replaces an existing file.
        os.rename(src, dst)
        return
    # No check-then-rename fallback. Unsupported filesystems must fail closed.
    fn = getattr(ctypes.CDLL(None, use_errno=True), 'renameat2', None)
    if fn is None:
        raise OSError("Exclusive rename unavailable")
    fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    fn.restype = ctypes.c_int
    if fn(-100, os.fsencode(src), -100, os.fsencode(dst), 1) != 0:  # AT_FDCWD, RENAME_NOREPLACE
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def _organize(item, roots, dialogs, picker, box):
    source = Path(item['path'])
    before = source.lstat()
    if not stat.S_ISREG(before.st_mode) or not _in_library(source.parent.resolve(), roots):
        raise OSError("Invalid source")
    title = item["title"]
    if item["year"]:
        title += ' (' + item["year"] + ')'
    if item["episode"]:
        title += ' ' + item["episode"]
    name = dialogs.askstring("Rename or move", "New name without extension", initialvalue=title)
    if name is None:
        return 0
    name = name.strip()
    if not name or name.startswith('.') or name.endswith('.') or re.search(r'[\\/:*?"<>|\x00-\x1f]', name):
        box.showwarning("Invalid filename", "Choose a visible filename without special characters.")
        return 0
    folder = source.parent.resolve()
    if box.askyesno("Location", "Choose a different library folder?"):
        choice = picker.askdirectory(mustexist=True, initialdir=str(folder))
        if not choice:
            return 0
        folder = Path(choice).resolve(strict=True)
    dest = folder / (name + source.suffix)
    if not _in_library(folder, roots) or (os.name == "nt" and dest.is_reserved()):
        box.showwarning("Invalid location", "Use a valid filename inside a visible library folder.")
        return 0
    if dest == source:
        return 0
    if not box.askyesno("Move this video?", f"From\n{source}\n\nTo\n{dest}\n\nSeparate artwork and subtitles will stay in place.", default='no'):
        return 0
    item["path"] = str(dest)
    if item["description"] == source.name:
        item["description"] = dest.name
    payload = _encode(item)
    _exclusive_move(source, dest, before)
    return payload


class _ProviderRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        parsed = urlsplit(newurl)
        if (parsed.scheme != "https" or parsed.port not in (None, 443) or parsed.username is not None
                or parsed.hostname not in {"v3-cinemeta.strem.io", "cinemeta-catalogs.strem.io"}):
            return None
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _lookup(item, dialogs, box):
    kind = 'series' if item['kind'] == 'Series' else 'movie'
    query = dialogs.askstring("Find on Cinemeta",
        f"OK sends the title below and the type ({kind}) to v3-cinemeta.strem.io.",
        initialvalue=item['title'])
    if query is None:
        return False
    query = query.strip()
    if not 1 <= len(query) <= 180 or re.search(r'[\\/\x00-\x1f]', query):
        box.showwarning("Invalid search", "Enter up to 180 characters without slashes or paths.")
        return False
    url = f"https://v3-cinemeta.strem.io/catalog/{kind}/top/search={quote(query, safe='')}.json"
    with build_opener(_ProviderRedirect).open(url, timeout=10) as response:
        payload = response.read(4194305)
    if len(payload) > 4194304:
        return False
    data = json.loads(payload)
    choices = []
    for row in data.get("metas", []) if isinstance(data, dict) and isinstance(data.get("metas"), list) else []:
        if not isinstance(row, dict) or row.get('type') != kind or not re.fullmatch(r'tt[0-9]{5,12}', str(row.get('id'))):
            continue
        title = row.get('name')
        if not isinstance(title, str) or not title.strip() or len(title) > 256:
            continue
        year = re.match(r'[0-9]{4}', str(row.get('releaseInfo') or row.get('released')))
        year = year.group() if year else ''
        score = 2 * (title.casefold() == query.casefold()) + bool(year and item['year'] == year)
        choices.append((score, title, year, row))
    if not choices:
        box.showinfo("Cinemeta", "No matching titles.")
        return False
    choices = sorted(choices, key=lambda x: -x[0])[:12]
    labels = [f"{i}. {title}  {year}  {row['id']}" for i, (_, title, year, row) in enumerate(choices, 1)]
    number = dialogs.askinteger("Choose a match", "\n".join(labels) + "\n\nApply details from result number",
                                 minvalue=1, maxvalue=len(labels), initialvalue=1)
    if not number:
        return False
    _, item["title"], year, row = choices[number-1]
    item["year"] = year or item["year"]
    desc = row.get("description")
    if isinstance(desc, str) and desc.strip() and len(desc) <= 2048:
        item["description"] = desc
    return True


def _edit(item, dialogs, box):
    for key, label, limit in [('title', 'Title', 256), ('year', 'Year', 4),
                              ('episode', 'Episode code, for example S01E03', 7), ('description', 'Description', 2048)]:
        text = dialogs.askstring("Edit details", label, initialvalue=item[key])
        if text is None:
            return False
        text = text.strip()
        if key == 'episode':
            text = text.upper()
        if (len(text) > limit or (key == 'title' and not text)
                or (key == 'year' and text and not re.fullmatch('[0-9]{4}', text))
                or (key == 'episode' and text and not re.fullmatch('S[0-9]{1,2}E[0-9]{1,3}', text))):
            box.showwarning("Invalid details", f"Check the {key} field.")
            return False
        item[key] = text
    item['kind'] = "Series" if item['episode'] or box.askyesno('Edit details', 'Part of a series?') else "Movie"
    return box.askokcancel("Save details?", "Save these changes to LoomTV on this computer?")


def _encode(item):
    out = json.dumps(item, ensure_ascii=False).encode()
    if len(out) > 131072:
        raise ValueError('Metadata too large')
    return out


def _present(mode, item, roots):
    from tkinter import filedialog, simpledialog, messagebox
    path = Path(item['path'])
    if not path.is_absolute():
        return -1
    if mode == 1:
        if not _edit(item, simpledialog, messagebox):
            return 0
    elif mode == 2:
        poster = filedialog.askopenfilename(title='Choose poster', filetypes=[('Images', '*.jpg *.jpeg *.png *.webp')])
        if not poster:
            return 0
        item["poster"] = poster
    elif mode == 3:
        info = path.stat()
        modified = datetime.datetime.fromtimestamp(info.st_mtime).strftime('%Y-%m-%d %H:%M')
        messagebox.showinfo("File info", f"{path}\n\n{info.st_size:,} bytes\nModified {modified}")
        return 0
    elif mode == 4:
        command = ['explorer.exe', '/select,', str(path)] if os.name == 'nt' else ['xdg-open', str(path.parent)]
        subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return 0
    elif mode == 5:
        return _organize(item, roots, simpledialog, filedialog, messagebox)
    elif mode == 6:
        if not messagebox.askokcancel("Reset local details?", "Use the filename and nearby artwork again?"):
            return 0
    elif mode == 7:
        if not _lookup(item, simpledialog, messagebox):
            return 0
    else:
        return -1
    return _encode(item)


def _roots(data):
    paths = json.loads(data)
    if not isinstance(paths, list) or not all(isinstance(p, str) and Path(p).is_absolute() for p in paths):
        raise ValueError("Invalid folder list")
    return tuple(Path(p).resolve() for p in paths)


def handle(op, mode, a, b):
    global _watcher
    try:
        if op == 6:
            return _present(mode, json.loads(a), _roots(b) if mode == 5 else ())
        if op in (7, 9):
            if _watcher:
                _watcher.stop.set()
                _watcher = None
            if op == 7:
                roots = _roots(a)
                if roots:
                    _watcher = _Watch(roots)
            return 0
        if op == 8:
            if _watcher and _watcher.pending.is_set():
                _watcher.pending.clear()
                return 1
            return 0
    except (ValueError, OSError, TypeError, KeyError, RuntimeError):
        return -1
    return -1
