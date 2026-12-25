"""One cancellable local analysis worker. The host's RPC thread never waits for decoding."""
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import threading

_CONTENTS = Path(sys.executable).parent / 'Contents'
_worker = None


def _windows_job(pid):
    # Attach before sending the request so cancellation also stops FFmpeg.
    import ctypes
    from ctypes.wintypes import BOOL, DWORD, HANDLE
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateJobObjectW.restype = HANDLE
    kernel.OpenProcess.argtypes = [DWORD, BOOL, DWORD]
    kernel.OpenProcess.restype = HANDLE
    kernel.AssignProcessToJobObject.argtypes = [HANDLE, HANDLE]
    kernel.TerminateJobObject.argtypes = [HANDLE, DWORD]
    kernel.CloseHandle.argtypes = [HANDLE]
    job = kernel.CreateJobObjectW(None, None)
    process = kernel.OpenProcess(0x0101, False, pid)  # PROCESS_SET_QUOTA | PROCESS_TERMINATE
    try:
        if not job or not process or not kernel.AssignProcessToJobObject(job, process):
            if job:
                kernel.CloseHandle(job)
            raise OSError("Cannot attach the analysis process")
    finally:
        if process:
            kernel.CloseHandle(process)

    def finish():
        kernel.TerminateJobObject(job, 1)
        kernel.CloseHandle(job)

    return finish


class _Worker:
    def __init__(self, data):
        entry = _CONTENTS / 'Resources' / 'Server' / 'detection.mjs'
        binary = _CONTENTS / 'Helpers' / ('loom-node.exe' if os.name == 'nt' else 'loom-node')
        node = str(binary) if binary.is_file() else shutil.which('node')
        if not node or not entry.is_file() or not 0 < len(data) <= 16384:
            raise OSError("Analysis unavailable")
        env = {key: os.environ[key] for key in ('PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'FFMPEG_PATH')
               if key in os.environ}
        self.result = -1
        self.done = threading.Event()
        self.lock = threading.Lock()
        self.job = None
        self.proc = subprocess.Popen(
            [node, str(entry)], cwd=entry.parent, env=env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            start_new_session=os.name != 'nt',
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
        try:
            if os.name == 'nt':
                self.job = _windows_job(self.proc.pid)
            threading.Thread(target=self.run, args=(data,), daemon=True).start()
        except (OSError, RuntimeError):
            self.cancel()
            self.proc.communicate()
            raise

    def cancel(self):
        with self.lock:
            if self.job:
                self.job()
                self.job = None
            elif self.proc.poll() is None:
                try:
                    if os.name == 'nt':
                        self.proc.kill()
                    else:
                        os.killpg(self.proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass

    def run(self, data):
        try:
            output, _ = self.proc.communicate(input=data, timeout=260)
            if self.proc.returncode == 0 and 0 < len(output) <= 4096:
                self.result = output
        except (OSError, subprocess.TimeoutExpired):
            self.cancel()
            self.proc.wait()
        finally:
            self.cancel()
            self.done.set()


def handle(op, mode, a, b):
    global _worker
    if op == 19:
        if _worker is None:
            return -1
        if not _worker.done.is_set():
            return 0
        result = _worker.result
        _worker = None
        return result
    if op not in (18, 20):
        return -1
    if _worker:
        _worker.cancel()
        _worker = None
    if op == 20:
        return 0
    try:
        _worker = _Worker(a)
        return 1
    except (OSError, RuntimeError):
        return 0
