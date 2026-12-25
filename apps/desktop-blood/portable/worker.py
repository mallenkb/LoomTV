"""Background Node jobs. Mirrors native/worker.m for Windows and Linux."""
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import threading
from urllib.parse import urlsplit

_CONTENTS = Path(sys.executable).parent / 'Contents'
_SLOTS = 19
_jobs = {}


class _Job:
    def __init__(self, script, request):
        entry = _CONTENTS / 'Resources' / 'Server' / 'workers' / (script + '.mjs')
        node = shutil.which('node')
        if not node or not entry.is_file():
            raise OSError("Job unavailable")
        self.result = None
        self.done = threading.Event()
        env = {k: v for k, v in os.environ.items() if k.upper() in {
            'PATH', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR',
            'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'APPDATA', 'FFMPEG_PATH', 'LANG', 'LOOMTV_DATA_DIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR'}}
        self.proc = subprocess.Popen(
            [node, '--no-warnings', str(entry)], cwd=entry.parent, env=env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
        threading.Thread(target=self._run, args=(request,), daemon=True).start()

    def _run(self, request):
        try:
            data, _ = self.proc.communicate(request, timeout=120)
            if self.proc.returncode == 0 and 0 < len(data) <= 64 * 1024 * 1024:
                self.result = data
        except (OSError, subprocess.TimeoutExpired):
            self.proc.kill()
            self.proc.communicate()
        finally:
            self.done.set()


def _cancel(slot):
    job = _jobs.pop(slot, None)
    if job and job.proc.poll() is None:
        job.proc.terminate()


def handle(op, slot, a, b):
    if op == 37:
        for key in list(_jobs):
            _cancel(key)
        return 0
    if op == 36:
        import webbrowser
        link = a.decode()
        parsed = urlsplit(link)
        if (parsed.scheme == 'https' and parsed.hostname and parsed.username is None
                and parsed.password is None and not any(c.isspace() for c in link)):
            webbrowser.open(link)
        return 0
    if not 0 <= slot < _SLOTS:
        return -1
    if op == 32:
        _cancel(slot)
        script = a.decode()
        if not re.fullmatch('[a-z-]{1,40}', script):
            return 0
        if script in ('details', 'enrich', 'discover', 'lookup'):
            from provider_key import inject
            b = inject(b, script)
        _jobs[slot] = _Job(script, b)
        return 1
    if op == 35:
        _cancel(slot)
        return 0
    job = _jobs.get(slot)
    if not job:
        return -1
    if op == 38:
        job.done.wait(2)
        return 0
    if not job.done.is_set():
        return 0
    if op == 33 and job.result is not None:
        return len(job.result)
    del _jobs[slot]
    return job.result if op == 34 and job.result is not None else -1
