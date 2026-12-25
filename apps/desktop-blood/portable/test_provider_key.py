"""Exercise only a synthetic credential store. Never invoke a system backend."""
import json
import unittest
from unittest.mock import patch

import provider_key


class ProviderKeyTests(unittest.TestCase):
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
