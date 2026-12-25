"""Exercise only a synthetic credential store. Never invoke a system backend."""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import provider_key


class ProviderKeyTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        state = patch.dict(os.environ, XDG_STATE_HOME=root.name)
        state.start()
        self.addCleanup(state.stop)
        self.path = Path(root.name) / "loomtv-blood/.env"
        self.path.parent.mkdir()

    @patch.object(provider_key, "_vault")
    def test_private_file_scoped_to_provider_and_worker(self, vault):
        self.path.write_text('# sample\nTMDB_API_KEY = "fixture.1"\nFANART_API_KEY=art\nTVDB_API_KEY=$(bad)\n')
        self.path.chmod(0o600)
        for mode in (0, 1, 2):
            self.assertEqual(provider_key.configure("tmdb", mode), 4)
        request = b'{"provider":"tmdb"}'
        self.assertEqual(json.loads(provider_key.inject(request, "details"))["api_key"], "fixture.1")
        self.assertNotIn("api_key", json.loads(provider_key.inject(request, "import")))
        self.assertEqual(provider_key._file_key("fanart"), "art")
        self.assertIsNone(provider_key._file_key("tvdb"))
        vault.assert_not_called()

    @unittest.skipIf(os.name == "nt", "POSIX permissions")
    def test_refuses_public_and_linked_files(self):
        self.path.write_text("OMDB_API_KEY=test")
        self.path.chmod(0o644)
        self.assertIsNone(provider_key._file_key("omdb"))
        self.path.chmod(0o600)
        target = self.path.rename(self.path.with_name("target"))
        self.path.symlink_to(target)
        self.assertIsNone(provider_key._file_key("omdb"))

    @patch.object(provider_key, "_vault")
    def test_only_named_workers_receive_their_own_key(self, vault):
        vault.return_value.get_password.return_value = "fixture"
        for provider in ("tmdb", "tvdb", "omdb", "mdblist", "fanart"):
            request = json.dumps({"provider": provider, "api_key": "discard"}).encode()
            for script in ("details", "enrich"):
                result = json.loads(provider_key.inject(request, script))
                expected = "enrich" if provider in ("mdblist", "fanart") else "details"
                if script == expected:
                    self.assertEqual(result["api_key"], "fixture")
                    vault.return_value.get_password.assert_called_with(provider_key._SERVICE, provider)
                else:
                    self.assertNotIn("api_key", result)
        self.assertNotIn("api_key", json.loads(provider_key.inject(b'{"provider":"other","api_key":"discard"}', 'details')))
        self.assertEqual(vault.return_value.get_password.call_count, 5)

    @patch.object(provider_key, "_vault", side_effect=RuntimeError("locked"))
    def test_unavailable_store_has_no_fallback(self, vault):
        self.assertEqual(provider_key.configure("unknown", 1), 0)
        vault.assert_not_called()
        self.assertEqual(provider_key.configure("tmdb", 0), 0)
        self.assertEqual(json.loads(provider_key.inject(b'{"provider":"tmdb"}', 'details'))["api_key"], "")
