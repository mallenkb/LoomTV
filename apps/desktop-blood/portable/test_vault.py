"""Offline coverage for credential updates, without invoking the user's keychain."""
import unittest
from unittest.mock import Mock

import vault


class VaultTests(unittest.TestCase):
    def setUp(self):
        self.data = {}
        self.store = Mock()
        self.store.get_password.side_effect = lambda _, key: self.data.get(key)
        self.store.set_password.side_effect = self.save
        self.store.delete_password.side_effect = lambda _, key: self.data.pop(key)

    def save(self, service, key, value):
        self.assertEqual(service, vault._SERVICE)
        self.assertLessEqual(len(value.encode('utf-16-le')), 2560)
        self.data[key] = value

    def test_large_update_and_replacement(self):
        large = '🎥' * 2000
        self.assertEqual(vault._write(self.store, large), 1)
        self.assertEqual(vault._read(self.store)[1], large)
        old = set(self.data) - {vault._ACCOUNT}
        self.assertEqual(vault._write(self.store, 'new'), 1)
        self.assertEqual(vault._read(self.store)[1], 'new')
        self.assertTrue(old.isdisjoint(self.data))

    def test_interruption_before_header_preserves_previous_addresses(self):
        vault._write(self.store, 'original')

        def interrupt(service, key, value):
            if key == vault._ACCOUNT:
                raise OSError('store locked')
            self.save(service, key, value)

        self.store.set_password.side_effect = interrupt
        with self.assertRaises(OSError):
            vault._write(self.store, 'replacement')
        self.assertEqual(vault._read(self.store)[1], 'original')

    def test_broken_index_never_overwrites_saved_addresses(self):
        self.data[vault._ACCOUNT] = '{"run": 1, "count": -1}'
        with self.assertRaises(OSError):
            vault._write(self.store, 'replacement')
        self.store.set_password.assert_not_called()


class NativeVaultTests(unittest.TestCase):
    def test_macos_isolated_restart(self):
        import os
        from pathlib import Path
        import subprocess
        import sys
        from tempfile import TemporaryDirectory

        if sys.platform != "darwin":
            self.skipTest("macOS only")
        app = Path(__file__).resolve().parents[1]
        with TemporaryDirectory() as root:
            entry = Path(root) / "fixture.m"
            exe = Path(root) / "fixture"
            entry.write_text(r"""
#import "vault.m"
int main(int argc, char **argv) {
    @autoreleasepool {
        if (!LoomTestVault() || !testVault().length) return 2;
        const uint8_t input[] = "{\"addons\":[{\"id\":\"demo\",\"url\":\"https://example.invalid/manifest.json\"}]}";
        uint8_t data[sizeof(input)];
        if (argc == 1) {
            if (loom_media_vault_read(data, sizeof(data)) != 0) return 3;
            return loom_media_vault_write(input, sizeof(input)-1) == 1 ? 0 : 4;
        }
        if (loom_media_vault_read(data, 1) != -1) return 5;
        if (loom_media_vault_read(data, sizeof(data)) != sizeof(input)-1) return 6;
        return memcmp(input, data, sizeof(input)-1) != 0;
    }
}
""")
            subprocess.run(["clang", "-DLOOM_TESTING=1", "-fobjc-arc", "-I", str(app / "native"),
                            "-framework", "AppKit", "-framework", "Security", "-framework", "ImageIO",
                            "-framework", "CoreGraphics", str(entry), "-o", str(exe)], check=True)
            env = dict(os.environ, XDG_STATE_HOME=root, LOOMTV_TEST_VAULT="1")
            subprocess.run([str(exe)], env=env, check=True, timeout=10)
            subprocess.run([str(exe), "read"], env=env, check=True, timeout=10)
            self.assertEqual((Path(root) / 'loomtv-blood/test-vault.json').stat().st_mode & 0o777, 0o600)
