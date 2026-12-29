"""Pin parsing and the bump script's published-release boundary, with no network calls."""

from io import BytesIO
import json
from pathlib import Path
import runpy
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "subspace-installer/lib"))
from stargate_pin import PinError, RUNTIME, parse_pin, write_pin  # noqa: E402


class StargatePinTests(unittest.TestCase):
    def test_literal_reader_and_writer_round_trip_the_installer_source(self):
        text = (ROOT / RUNTIME).read_text()
        pin = parse_pin(text)
        self.assertEqual(parse_pin(write_pin(text, pin.release, pin.ref)), pin)

    def test_bump_script_uses_the_published_latest_endpoint_and_rejects_an_invalid_reply(self):
        script = runpy.run_path(str(ROOT / "scripts/stargate-pin.py"))

        def latest(**fields):
            def open_release(request, *, timeout):
                self.assertTrue(request.full_url.endswith("/releases/latest"))
                return BytesIO(json.dumps({"tag_name": "v1.2.3", "draft": False, "prerelease": False,
                                           **fields}).encode())
            return script["GitHub"](opener=open_release).latest()

        self.assertEqual(latest()["tag"], "v1.2.3")
        for fields in ({"draft": True}, {"prerelease": True}, {"draft": "false"}):
            with self.subTest(fields=fields), self.assertRaises(PinError):
                latest(**fields)


if __name__ == "__main__":
    unittest.main()
