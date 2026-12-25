"""Synthetic protocol tests. Do not open dialogs or start external services."""

import io
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import host


class HostTests(unittest.TestCase):
    def exchange(self, request):
        output = io.BytesIO()
        host.serve(io.BytesIO(request), output)
        return output.getvalue()

    def test_payloads_and_signed_modes(self):
        request = host.REQUEST.pack(27, -1, 2, 1) + b"a\x00b" + host.REQUEST.pack(28, 1, 0, 0)
        with patch.object(host, "handle", side_effect=[b"\x00\xff", 400]) as handle:
            result = self.exchange(request)
            self.assertEqual(handle.call_args_list[0].args, (27, -1, b"a\x00", b"b"))
            self.assertEqual(result, host.RESPONSE.pack(0, 2) + b"\x00\xff" + host.RESPONSE.pack(400, 0))

    @unittest.skipUnless(find_spec("PIL"), "requires portable Pillow dependency")
    def test_backdrops_crop_to_viewport_before_upload(self):
        # Each pixel stores its source x and y in red and green.
        raster = bytes(c for y in range(80) for x in range(160) for c in (x, y, 0))
        with TemporaryDirectory() as root:
            path = Path(root) / "grid.ppm"
            path.write_bytes(b"P6\n160 80\n255\n" + raster)
            name = str(path).encode()
            for mode, height, start, end in (
                (500 * 256 + 2, 684, (60, 0), (99, 79)),
                (4000 * 256 + 4, 600, (0, 20), (159, 59)),
                (4, 600, (0, 0), (159, 79)),
            ):
                reply = self.exchange(host.REQUEST.pack(2, mode, len(name), 0) + name)
                offset = host.RESPONSE.size
                self.assertEqual(reply[:offset], host.RESPONSE.pack(0, 1200 * height * 4))
                self.assertEqual(reply[offset:offset+2], bytes(start))
                self.assertEqual(reply[-4:-2], bytes(end))
            for invalid in (6, 500 * 256 + 3, 499 * 256 + 2, 8001 * 256 + 4):
                self.assertEqual(host.poster(path, invalid), 0)

    def test_incomplete_requests_do_not_dispatch(self):
        with patch.object(host, "handle") as handle:
            for frame in [b"garbage", host.REQUEST.pack(2, 0, 1, 0),
                          host.REQUEST.pack(1, 0, 0, 16 * 1024 * 1024 + 1)]:
                self.assertEqual(self.exchange(frame), b"")
            handle.assert_not_called()

    def test_failed_requests_preserve_message_boundaries(self):
        with patch.object(host, "handle", side_effect=[OSError(), bytes(4194305), 1]):
            reply = self.exchange(host.REQUEST.pack(8, 0, 0, 0) * 3)
        self.assertEqual(reply, host.RESPONSE.pack(-1, 0) * 2 + host.RESPONSE.pack(1, 0))


if __name__ == "__main__":
    unittest.main()
