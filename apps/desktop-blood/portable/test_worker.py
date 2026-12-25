"""Exercise the child process boundary with isolated fixtures and no window."""

import io
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import host
import worker


class WorkerTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name).resolve()
        self.contents = self.folder / 'Fixture.app' / 'Contents'
        scripts = self.contents / 'Resources' / 'Server' / 'workers'
        scripts.mkdir(parents=True)
        (scripts / 'echo.mjs').write_text(
            "import { readFileSync } from 'node:fs'; process.stdout.write(readFileSync(0));")
        (scripts / 'idle.mjs').write_text("setTimeout(() => {}, 30000);")
        (scripts / 'fail.mjs').write_text("process.exit(1);")
        contents = patch.object(worker, '_CONTENTS', self.contents)
        contents.start()
        self.addCleanup(contents.stop)
        self.addCleanup(host.handle, 37, 0, b'', b'')

    def rpc(self, op, slot, name=b'', payload=b''):
        request = host.REQUEST.pack(op, slot, len(name), len(payload)) + name + payload
        sink = io.BytesIO()
        host.serve(io.BytesIO(request), sink)
        status, size = host.RESPONSE.unpack_from(sink.getvalue())
        if not size:
            return status
        data = sink.getvalue()[host.RESPONSE.size:]
        self.assertEqual(len(data), size)
        return data

    def test_background_jobs_have_distinct_slots_in_both_hosts(self):
        import re
        root = Path(__file__).resolve().parents[1]
        source = (root / "src/worker.blood").read_text()
        slots = dict(re.findall(r"const SLOT_(\w+): u64 = (\d+)", source))
        self.assertEqual(int(slots.pop("COUNT")), worker._SLOTS)
        self.assertEqual(sorted(map(int, slots.values())), list(range(worker._SLOTS)))
        self.assertIn(f"SLOTS = {worker._SLOTS} ", (root / "native/worker.m").read_text())

    def test_parallel_slots_and_consumption(self):
        data = json.dumps({'caption': 'x' * 200000}).encode()
        self.assertEqual(self.rpc(32, 0, b'idle'), 1)
        self.assertEqual(self.rpc(32, 1, b'echo', data), 1)
        self.assertEqual(self.rpc(38, 1), 0)
        self.assertEqual(self.rpc(33, 1), len(data))
        self.assertEqual(self.rpc(34, 1), data)
        self.assertEqual(self.rpc(33, 1), -1)
        self.assertEqual(self.rpc(33, 0), 0)
        self.assertEqual(self.rpc(37, 0), 0)
        self.assertEqual(self.rpc(33, 0), -1)

    def test_replacement_and_failure(self):
        self.assertEqual(self.rpc(32, 3, b'../echo'), 0)
        self.assertEqual(self.rpc(32, worker._SLOTS - 1, b'echo'), 1)
        self.assertEqual(self.rpc(32, worker._SLOTS, b'echo'), -1)
        self.assertEqual(self.rpc(32, 3, b'idle'), 1)
        self.assertEqual(self.rpc(32, 3, b'fail'), 1)
        self.rpc(38, 3)
        self.assertEqual(self.rpc(33, 3), -1)

    @unittest.skipUnless(sys.platform == 'darwin', 'Apple frameworks required')
    def test_macos_worker_with_packaged_node(self):
        app = Path(__file__).resolve().parents[1]
        bundled = app / 'out/LoomTV Blood.app/Contents/Helpers/loom-node'
        if not bundled.is_file():
            self.skipTest('Build the macOS package first.')
        helpers = self.contents / 'Helpers'
        helpers.mkdir()
        (helpers / 'loom-node').symlink_to(bundled)
        executable = self.contents / 'MacOS/Fixture'
        executable.parent.mkdir()
        # Compile a command-line harness. Only the worker is linked, never the GUI.
        subprocess.run(['xcrun', 'clang', '-fobjc-arc', '-framework', 'AppKit',
                        '-framework', 'Foundation', '-framework', 'Security', '-I', str(app / 'native'),
                        '-x', 'objective-c', '-', '-o', str(executable)], check=True,
                       input=b"""
#import "worker.m"
#include <assert.h>
int main(void) {
    @autoreleasepool {
        const uint8_t echo[] = "echo", idle[] = "idle";
        uint8_t data[200000], reply[200000];
        memset(data, 'x', sizeof(data));
        assert(!loom_worker_start(0, (const uint8_t *)"../echo", 7, data, 1));
        assert(loom_worker_start(0, idle, 4, data, 1));
        assert(loom_worker_start(1, echo, 4, data, sizeof(data)));
        loom_worker_wait(1);
        assert(loom_worker_size(0) == 0);
        loom_worker_cancel(0);
        assert(loom_worker_size(0) == -1);
        assert(loom_worker_size(1) == sizeof(data));
        assert(loom_worker_take(1, reply, sizeof(reply)) == sizeof(data));
        assert(memcmp(data, reply, sizeof(data)) == 0);
        assert(loom_worker_size(1) == -1);
    }
    return 0;
}
""")
        subprocess.run([str(executable)], cwd=self.folder, timeout=10, check=True)


if __name__ == '__main__':
    unittest.main()
