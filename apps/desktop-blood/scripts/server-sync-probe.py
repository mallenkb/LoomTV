"""Headless portable client for server-sync.integration.test.mjs."""
from pathlib import Path
import json
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "portable"))
import server

test = json.load(sys.stdin)
assert test["origin"].startswith("https://127.0.0.1:")
client = server.Session(test["origin"], {"leaf": test["leaf"]})
server._attach(client)
server._dialog = lambda _, callback: callback()
server._credentials = lambda _, create: ("Fixture", test["password"])
server._choose_profile = lambda profiles: (profiles[0]["id"], None)
catalog = client.sync(0, {})
assert len(catalog["rows"]) == 1
assert catalog["rows"][0]["completed"]
req = {"scope": catalog["scope"], "id": catalog["rows"][0]["id"], "value": True}
assert client.sync(1, req)["rows"][0]["favorite"]
req.update(value=False, position=12, duration=100, completed=False, history=True)
row = client.sync(5, req)["rows"][0]
assert not row["favorite"] and not row["completed"] and row["position"] == 12
assert not client.sync(2, req)["rows"][0]["listed"]
profile = client.selection()
client.call("profiles/" + server._segment(profile) + "/select", "POST", {})
client.work(1, req)
assert json.loads(server._events.get_nowait()[2]) == {"issue": 5}
