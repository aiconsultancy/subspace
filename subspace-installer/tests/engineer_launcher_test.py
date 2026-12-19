#!/usr/bin/env python3
"""Exercise the isolated launcher without a deployed model provider or systemd writes."""

from dataclasses import asdict
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

LIB = Path(__file__).resolve().parents[1] / "lib"
sys.path.insert(0, str(LIB))
import engineer_install  # noqa: E402
import engineer_launcher as launcher  # noqa: E402


STUB = r'''
import json, os, subprocess, sys
from pathlib import Path

args = sys.argv[1:]
home = Path(os.environ["HOME"])
fixture = home.parent
config = json.loads(Path(os.environ["OPENCODE_CONFIG"]).read_text())
key = os.environ.get("CLIPROXYAPI_API_KEY")
sid = "ses_example123"
mode = (fixture / "behaviour").read_text()
with (fixture / "calls").open("a") as calls:
    calls.write(json.dumps({"args": args, "hasKey": key is not None}) + "\n")
assert str(home) in os.environ["OPENCODE_DB"] and (home.stat().st_mode & 0o077) == 0
assert config["agents"]["engineer"]["steps"] == 8
assert config["mcp"] == {"servers": {}} and config["plugins"] == []
assert "--standalone" in args
if "run" in args:
    assert key and key == (fixture / "proxy-key").read_text().rstrip("\n")
    assert key not in json.dumps(config)
    attachment = Path(args[args.index("--file") + 1])
    assert json.loads(attachment.read_text())["operatorRequest"] == "Check the fixture service"
    assert key.encode() not in subprocess.check_output([config["shell"], "-c", "env"])
    if mode == "oversize":
        print("x" * (1024 * 1024))
        sys.exit(0)
    if mode in {"provider", "provider-after-tool"}:
        if mode == "provider-after-tool":
            print(json.dumps({"type": "tool_use", "sessionID": sid}))
        print(json.dumps({"type": "error", "sessionID": sid, "error": {"type": "provider.auth"}}))
        sys.exit(1)
    print(json.dumps({"type": "text", "sessionID": sid, "part": {"text": key}}))
    print(json.dumps({"type": "text", "sessionID": sid, "part": {"text": "Gateway diagnosis is complete."}}))
    print(json.dumps({"type": "step_finish", "sessionID": sid, "part": {"reason": "stop"}}))
else:
    assert {"session", "export", "--sanitize"} <= set(args) and key is None
    name, _, effort = config["model"].partition("#")
    provider, model = name.split("/", 1)
    info = {"providerID": provider, "id": model, **({"variant": effort} if effort else {})}
    print(json.dumps({"info": {"id": sid if mode != "wrong-session" else "ses_wrong", "model": info}}))
'''


class LauncherTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name)
        self.cli = self.state / "opencode"
        self.cli.write_text(f"#!{sys.executable}\n" + STUB)
        self.cli.chmod(0o700)
        self.secret = "synthetic-example-provider-secret"
        self.template = self.state / "engineer-opencode.json"
        self.profile("openai-proxy/example-model#medium")
        env = patch.dict(os.environ, {"CREDENTIALS_DIRECTORY": str(self.state)})
        env.start()
        self.addCleanup(env.stop)
        self.transients = []

    def profile(self, model):
        for path, (text, mode, _) in engineer_install.model_files(
                self.state, {"model": model, "providers": {}}, self.secret, LIB.parent).items():
            path.write_text(text)
            path.chmod(mode)
        mounted = self.state / "proxy-key"
        mounted.write_bytes((self.state / engineer_install.PROXY_KEY).read_bytes())
        mounted.chmod(0o600)

    def run_model(self, behaviour="success"):
        (self.state / "behaviour").write_text(behaviour)

        def root(*args, **kwargs):
            self.transients.append(args)
            self.assertEqual(args[0], "/usr/bin/systemd-run")
            self.assertIn("--property=User=ss-fleet-engineer", args)
            self.assertIn("--property=KillMode=control-group", args)
            self.assertIn("--property=RuntimeMaxSec=300", args)
            self.assertIn(f"--property=LoadCredential=proxy-key:{self.state / 'proxy-key'}", args)
            self.assertIn("--unit=subspace-fleet-engineer-attempt-4.service", args)
            self.assertNotIn(self.secret, str(args))
            self.assertIsNone(kwargs["timeout"])
            if behaviour == "stopped":
                return subprocess.CompletedProcess(args, 1)
            directory, template = map(Path, args[-3:-1])
            result = launcher.attempt(directory, template, args[-1], cli=self.cli)
            (directory / "result.json").write_text(json.dumps(asdict(result)))
            return subprocess.CompletedProcess(args, 0)

        return launcher.model_run(self.state, self.template, "proxy-key", {"operatorRequest": "Check the fixture service"}, 4, root)

    def test_runs_and_exports_one_verified_session_with_key_only_for_inference(self):
        result = self.run_model()
        self.assertEqual(result, launcher.ModelResult("model session verified", verified=True,
                                                     answer="[redacted] Gateway diagnosis is complete."))
        calls = [json.loads(line) for line in (self.state / "calls").read_text().splitlines()]
        self.assertEqual([call["hasKey"] for call in calls], [True, False])
        self.assertNotIn(self.secret, json.dumps(calls))
        self.assertEqual(list(self.state.glob("model-*")), [])

    def test_a_selector_without_effort_can_be_verified(self):
        self.profile("openai-proxy/example-model")
        self.assertTrue(self.run_model().verified)

    def test_provider_failure_is_retryable_only_before_tools_run(self):
        self.assertEqual(self.run_model("provider"), launcher.ModelResult("model provider unavailable", retryable=True))
        self.assertEqual(self.run_model("provider-after-tool"), launcher.ModelResult("model result unverified"))

    def test_wrong_session_and_oversized_receipts_are_rejected(self):
        for behaviour in ("wrong-session", "oversize"):
            with self.subTest(behaviour=behaviour):
                self.assertEqual(self.run_model(behaviour), launcher.ModelResult("model result unverified"))

    def test_transient_stopped_before_receipt_is_not_retryable(self):
        self.assertEqual(self.run_model("stopped"), launcher.ModelResult("model attempt stopped without a receipt"))

    def test_missing_credential_does_not_launch(self):
        (self.state / "proxy-key").unlink()
        self.assertEqual(self.run_model(), launcher.ModelResult("model unavailable", retryable=True))
        self.assertEqual(self.transients, [])

    def test_ancestor_project_configuration_prevents_launch(self):
        (self.state / "AGENTS.md").touch()
        self.assertEqual(self.run_model(), launcher.ModelResult("model unavailable: conflicting harness configuration"))
        self.assertEqual(self.transients, [])


if __name__ == "__main__":
    unittest.main()
