#!/usr/bin/env python3
"""Exercise the isolated launcher without a deployed model provider or systemd writes."""

import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

LIB = Path(__file__).resolve().parents[1] / "lib"
sys.path.insert(0, str(LIB))
import engineer_install  # noqa: E402
import engineer_launcher as launcher  # noqa: E402
from engineer_model import ModelStatus  # noqa: E402


PINNED_CLI = Path("/opt/subspace-fleet/bin/opencode")
STUB = r'''
import json, os, subprocess, sys
from pathlib import Path

args = sys.argv[1:]
home = Path(os.environ["HOME"])
fixture = home.parents[1]
config = json.loads(Path(os.environ["OPENCODE_CONFIG"]).read_text())
settings = json.loads((fixture / "engineer.json").read_text())
key = os.environ.get(settings["proxyKeyEnv"])
sid = "ses_example123"
mode = (fixture / "behaviour").read_text()
with (fixture / "calls").open("a") as calls:
    calls.write(json.dumps({"args": args, "hasKey": key is not None}) + "\n")
assert str(home) in os.environ["OPENCODE_DB"] and (home.stat().st_mode & 0o077) == 0
assert config["agents"]["engineer"]["steps"] == 8
assert config["mcp"] == {"servers": {}} and config["plugins"] == []
assert "--standalone" in args
if "run" in args:
    assert key and key == settings["proxyKey"]
    assert key not in json.dumps(config)
    assert json.loads((home / "diagnostics.json").read_text())["operatorRequest"] == "Check the fixture service"
    assert key.encode() not in subprocess.check_output([config["shell"], "-c", "env"])
    if mode == "oversize":
        print("x" * (1024 * 1024))
        sys.exit(0)
    if mode in {"provider", "provider-after-tool"}:
        if mode == "provider-after-tool":
            print(json.dumps({"type": "tool_use", "sessionID": sid}))
        print(json.dumps({"type": "error", "sessionID": sid, "error": {"type": "provider.auth"}}))
        sys.exit(1)
    answer = "é界" * 2000 if mode == "unicode" else f"Gateway responding. password={key} Diagnosis complete."
    print(json.dumps({"type": "text", "sessionID": sid, "part": {"text": answer}}))
    print(json.dumps({"type": "step_finish", "sessionID": sid, "part": {"reason": "stop"}}))
else:
    assert {"session", "export", "--sanitize"} <= set(args) and key is None
    model = settings["sessionModel"] if mode != "wrong-model" else {"id": "fixture-mismatch"}
    print(json.dumps({"info": {"id": sid, "model": model}}))
'''


class LauncherTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name)
        app = self.state / "app"
        (app / "bin").mkdir(parents=True)
        (app / "lib").mkdir()
        self.script = app / "lib/engineer_launcher.py"
        shutil.copyfile(LIB / self.script.name, self.script)
        cli = app / "bin/opencode"
        cli.write_text(f"#!{sys.executable}\n" + STUB)
        cli.chmod(0o700)
        self.secret = "synthetic-example-provider-secret"
        template = self.state / "engineer-opencode.json"
        model = "openai-proxy/example-model#medium"
        template.write_text(json.dumps(engineer_install.model_profile({"model": model, "providers": {}}, LIB.parent)))
        self.settings = self.state / "engineer.json"
        self.settings.write_text(json.dumps({"opencodeConfig": str(template), "model": model, "proxyKey": self.secret,
                                             "proxyKeyEnv": "CLIPROXYAPI_API_KEY", "sessionModel": {
                                                 "providerID": "openai-proxy", "id": "example-model", "variant": "medium"}}))
        self.transients = []
        self.active = False
        self.context = {"operatorRequest": "Check the fixture service"}

    def run_child(self, args):
        result = subprocess.run([sys.executable, self.script, *args[-2:]], env={"PYTHONPATH": str(LIB)},
                                check=False, capture_output=True, timeout=10)
        self.active = False
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        return result

    def root(self, *args, **kwargs):
        if args[0] == "/usr/bin/systemctl":
            return subprocess.CompletedProcess(args, 0, "active\n" if self.active else "inactive\n")
        self.transients.append(args)
        self.assertEqual(args[0], "/usr/bin/systemd-run")
        self.assertIn("--property=User=ss-fleet-engineer", args)
        self.assertIn("--property=RuntimeMaxSec=300", args)
        self.assertIn("--unit=subspace-fleet-engineer-attempt-4.service", args)
        self.assertNotIn(self.secret, str(args))
        self.assertNotIn("LoadCredential", str(args))
        self.assertIsNone(kwargs["timeout"])
        if self.behaviour == "interrupted":
            self.active = True
            raise InterruptedError("fixture worker restarted")
        if self.behaviour == "stopped":
            return subprocess.CompletedProcess(args, 1)
        return self.run_child(args)

    def run_model(self, behaviour="success", sleep=lambda _: None):
        self.behaviour = behaviour
        (self.state / "behaviour").write_text(behaviour)
        return launcher.model_run(self.settings, self.state, self.context, 4, self.root, sleep=sleep)

    def discard(self):
        shutil.rmtree(launcher.attempt_path(self.state, 4))

    def test_runs_and_exports_one_verified_session_with_key_only_for_inference(self):
        result = self.run_model()
        self.assertEqual(result, launcher.ModelResult(ModelStatus.VERIFIED, "Gateway responding. [redacted] Diagnosis complete."))
        calls = [json.loads(line) for line in (self.state / "calls").read_text().splitlines()]
        self.assertEqual([call["hasKey"] for call in calls], [True, False])
        self.assertNotIn(self.secret, json.dumps(calls))

    def test_restart_waits_for_active_attempt_then_reuses_its_receipt(self):
        with self.assertRaises(InterruptedError):
            self.run_model("interrupted")
        resumed = self.run_model(sleep=lambda _: self.run_child(self.transients[0]))
        self.assertEqual(resumed.status, ModelStatus.VERIFIED)
        self.assertEqual(self.run_model(), resumed)
        self.assertEqual(len(self.transients), 1)

    def test_provider_failure_requires_explicit_retirement_before_retry(self):
        result = self.run_model("provider")
        self.assertEqual(result.status, ModelStatus.PROVIDER_UNAVAILABLE)
        self.assertTrue(result.status.retryable)
        self.assertEqual(self.run_model(), result)  # Same job keeps the original outcome.
        self.assertEqual(len(self.transients), 1)
        self.discard()  # The worker does this after settling the job and recording its retry.
        self.assertEqual(self.run_model().status, ModelStatus.VERIFIED)
        self.assertEqual(len(self.transients), 2)

    def test_provider_after_tool_wrong_model_and_oversize_are_unverified(self):
        for behaviour in ("provider-after-tool", "wrong-model", "oversize"):
            with self.subTest(behaviour=behaviour):
                self.assertEqual(self.run_model(behaviour).status, ModelStatus.UNVERIFIED)
                self.discard()

    def test_oversized_receipt_is_not_accepted(self):
        self.run_model()
        path = launcher.attempt_path(self.state, 4) / "result.json"
        path.write_text(json.dumps({"status": "verified", "answer": "x" * launcher.RECEIPT_LIMIT}))
        self.assertEqual(self.run_model().status, ModelStatus.UNVERIFIED)
        self.assertEqual(len(self.transients), 1)

    def test_non_ascii_answer_uses_same_byte_limit_for_write_and_read(self):
        answer = self.run_model("unicode").answer
        self.assertTrue(answer.startswith("é界"))
        self.assertLessEqual(len(answer.encode()), launcher.ANSWER_BYTES)
        receipt = (launcher.attempt_path(self.state, 4) / "result.json").read_bytes()
        self.assertIn("é界".encode(), receipt)
        self.assertLessEqual(len(receipt), launcher.RECEIPT_LIMIT)
        self.assertEqual(self.run_model().answer, answer)

    def test_transient_stopped_before_receipt_is_not_retryable(self):
        status = self.run_model("stopped").status
        self.assertEqual(status, ModelStatus.STOPPED)
        self.assertFalse(status.retryable)
        self.assertEqual(self.run_model().status, status)
        self.assertEqual(len(self.transients), 1)

    def test_missing_key_and_project_config_are_detected_inside_attempt(self):
        settings = json.loads(self.settings.read_text())
        self.settings.write_text(json.dumps({**settings, "proxyKey": ""}))
        self.assertEqual(self.run_model().status, ModelStatus.UNAVAILABLE)
        self.discard()
        self.settings.write_text(json.dumps(settings))
        (self.state / ".claude").mkdir()
        self.assertEqual(self.run_model().status, ModelStatus.CONFLICT)
        self.assertFalse((self.state / "calls").exists())

    @unittest.skipUnless(PINNED_CLI.is_file(), "needs the installed, pinned OpenCode")
    def test_pinned_harness_recognises_rendered_agent_and_limits(self):
        with TemporaryDirectory(dir=self.state) as directory:
            private = Path(directory)
            profile = self.state / "engineer-opencode.json"
            env = launcher.harness_env(private, profile)
            code, output = launcher.bounded([str(PINNED_CLI), "--standalone", "debug", "config"],
                                            private, env, launcher.OUTPUT_LIMIT, timeout=15)
            self.assertEqual(code, 0)
            document, = [source["info"] for source in json.loads(output) if source.get("path") == str(profile)]
            self.assertEqual(document["agents"]["engineer"]["steps"], 8)
            self.assertEqual(document["tool_output"], {"max_lines": 200, "max_bytes": 16384})
            self.assertEqual(document["shell"], str(LIB / "engineer-shell"))


if __name__ == "__main__":
    unittest.main()
