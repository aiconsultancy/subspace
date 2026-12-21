#!/usr/bin/env python3
"""Exercise the isolated launcher without a deployed model provider or systemd writes."""

from contextlib import redirect_stderr
from io import StringIO
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

LIB = Path(__file__).resolve().parents[1] / "lib"
sys.path.insert(0, str(LIB))
import engineer_install  # noqa: E402
import engineer_launcher as launcher  # noqa: E402
from engineer_model import ENGINEER_USER, MODEL_AGENT, MODEL_STEPS, ModelStatus  # noqa: E402
from fleet_proxy import PROXY_KEY_ENV  # noqa: E402
from runtime import harness_model, opencode_models, session_model  # noqa: E402


PINNED_CLI = Path("/opt/subspace-fleet/bin/opencode")


class IntegrationLaunchTests(unittest.TestCase):
    def test_runs_once_in_a_dynamic_unit_without_the_repair_lease_or_credentials(self):
        with TemporaryDirectory() as temp:
            state = Path(temp)
            calls = []

            def root(*args, **kwargs):
                calls.append(args)
                return subprocess.CompletedProcess(args, 0)

            def systemd(*args, **kwargs):
                self.assertEqual(args[-1], launcher.unit_name(42, integration=True))
                return subprocess.CompletedProcess(args, 0, "ActiveState=inactive\n")

            with patch.object(launcher, "Lease", side_effect=AssertionError("repair lock used")):
                result = launcher.integration_run(state, 42, ("/bin/true",), root, run=systemd)
                self.assertEqual(result.status, ModelStatus.CHECK_REQUIRED)
                self.assertEqual(launcher.recover_attempt(state, 42, integration=True, run=systemd), result)
                self.assertEqual(launcher.integration_run(state, 42, ("/bin/true",), root, run=systemd), result)

            self.assertEqual(len(calls), 1)
            flags = calls[0]
            workspace = launcher.integration_workspace(42)
            for setting in ("DynamicUser=yes", "NoNewPrivileges=yes", "ProtectSystem=strict", "PrivateNetwork=yes",
                            f"ReadWritePaths={workspace}", "RuntimeMaxSec=1200", "StandardError=null"):
                self.assertIn(f"--property={setting}", flags)
            self.assertNotIn("--property=StandardError=journal", flags)
            self.assertFalse(any("Credential" in flag or ENGINEER_USER in flag for flag in flags))
            self.assertEqual(flags[-5:-3], ("/usr/bin/env", "-i"))

    def test_receipt_recovery_does_not_replay_a_lost_launch(self):
        with TemporaryDirectory() as temp:
            state = Path(temp)

            def refused(*args, **kwargs):
                raise OSError("delivery unknown")

            def systemd(*args, **kwargs):
                return subprocess.CompletedProcess(args, 0, "ActiveState=inactive\n")

            with self.assertRaisesRegex(OSError, "delivery unknown"):
                launcher.integration_run(state, 42, ("/bin/true",), refused, run=systemd)
            result = launcher.integration_run(state, 42, ("/bin/true",), self.fail, run=systemd)
            self.assertEqual(result.status, ModelStatus.STOPPED)

    def test_profile_has_only_checkout_tools_and_no_provider_or_repair_settings(self):
        profile = engineer_install.integration_profile("example/model")
        self.assertEqual(profile["agents"]["integration"]["steps"], 30)
        self.assertEqual({rule["action"] for rule in profile["permissions"] if rule["effect"] == "allow"},
                         {"shell", "read", "glob", "grep", "edit"})
        self.assertEqual(profile["plugins"], [])
        self.assertEqual(profile["mcp"], {"servers": {}})
        self.assertNotIn("providers", profile)


STUB = r'''
import json, os, subprocess, sys
from pathlib import Path

args = sys.argv[1:]
home = Path(os.environ["HOME"])
fixture = home.parents[2]
config = json.loads(Path(os.environ["OPENCODE_CONFIG"]).read_text())
settings = json.loads((fixture / "engineer.json").read_text())
key = os.environ.get(PROXY_KEY_ENV)
sid = "ses_example123"
mode = (fixture / "behaviour").read_text()
with (fixture / "calls").open("a") as calls:
    calls.write(json.dumps({"args": args, "hasKey": key is not None}) + "\n")
assert str(home) in os.environ["OPENCODE_DB"] and (home.stat().st_mode & 0o077) == 0
assert Path.cwd() == home and Path(os.environ["TMPDIR"]) == home
assert config["agents"][config["default_agent"]]["steps"] == MODEL_STEPS
assert config["mcp"] == {"servers": {}} and config["plugins"] == []
assert "--standalone" in args
if "run" in args:
    assert "--agent" not in args and "--model" not in args
    assert key and key == settings["proxyKey"]
    assert key not in json.dumps(config)
    diagnostics = Path(args[args.index("--file") + 1])
    assert diagnostics.parent == home.parent and not (home / diagnostics.name).exists()
    assert json.loads(diagnostics.read_text())["operatorRequest"] == "Check the fixture service"
    assert key.encode() not in subprocess.check_output([config["shell"], "-c", "env"])
    if mode == "oversize":
        print("x" * (1024 * 1024))
        sys.exit(0)
    if mode == "home-result":
        (home / "result.json").write_text("not a launcher receipt")
    if mode in {"provider", "provider-after-tool", "provider-noise"}:
        if mode == "provider-after-tool":
            print(json.dumps({"type": "tool_use", "sessionID": sid}))
        if mode == "provider-noise":
            print("[diagnostic] provider request could not begin")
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
        # The subprocess fixture supplies the installer broker's successful lease.
        (app / "lib/engineer_reapplier.py").write_text(
            "from contextlib import nullcontext\nfrom types import SimpleNamespace\n"
            "from engineer_model import LockState\ndef Lease(spawn): return nullcontext(SimpleNamespace(lock=LockState.FREE))\n")
        self.script = app / "lib/engineer_launcher.py"
        shutil.copyfile(LIB / self.script.name, self.script)
        self.shell = app / "lib/engineer-shell"
        shutil.copyfile(LIB / self.shell.name, self.shell)
        self.shell.chmod(0o755)
        cli = app / "bin/opencode"
        cli.write_text(f"#!{sys.executable}\nPROXY_KEY_ENV = {PROXY_KEY_ENV!r}\nMODEL_STEPS = {MODEL_STEPS}\n" + STUB)
        cli.chmod(0o700)
        lease = patch.object(launcher, "Lease")
        self.lease = lease.start().return_value
        self.addCleanup(lease.stop)
        self.lease.__enter__.return_value.lock = launcher.LockState.FREE
        self.secret = "synthetic-example-provider-secret"
        template = self.state / "engineer-opencode.json"
        choice = {"family": "codex", "model": "example-model", "effort": "medium"}
        self.expected_model = session_model(choice)
        template.write_text(json.dumps(engineer_install.model_profile({"model": harness_model(choice), "providers": {}}, app)))
        self.settings = self.state / "engineer.json"
        self.settings.write_text(json.dumps({"opencodeConfig": str(template), "proxyKey": self.secret,
                                             "sessionModel": self.expected_model}))
        self.transients = []
        self.active = False
        self.systemctl_rc = 0
        self.context = {"operatorRequest": "Check the fixture service"}

    def run_child(self, args):
        result = subprocess.run([sys.executable, self.script, *args[-2:]], env={"PYTHONPATH": str(LIB)},
                                check=False, capture_output=True, timeout=10)
        self.active = False
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        return result

    def run_systemctl(self, *args, **kwargs):
        self.assertEqual(args, ("/usr/bin/systemctl", "show", "--property=ActiveState,LoadState", "--",
                                "subspace-fleet-engineer-attempt-4.service"))
        self.assertTrue(kwargs["capture"])
        output = "ActiveState=active\nLoadState=loaded\n" if self.active else "ActiveState=inactive\nLoadState=not-found\n"
        return subprocess.CompletedProcess(args, self.systemctl_rc, "" if self.systemctl_rc else output)

    def root(self, *args, **kwargs):
        self.transients.append(args)
        self.assertEqual(args[0], "/usr/bin/systemd-run")
        self.assertIn(f"--property=User={ENGINEER_USER}", args)
        self.assertIn("--property=RuntimeMaxSec=300", args)
        self.assertIn("--property=LogNamespace=subspace-fleet", args)
        self.assertIn("--property=StandardError=journal", args)
        self.assertIn("--unit=subspace-fleet-engineer-attempt-4.service", args)
        self.assertEqual(args[-3], str(Path(launcher.__file__).resolve()))
        self.assertEqual(args[-2], str(launcher.attempt_path(self.state.resolve(), 4)))
        self.assertEqual(args[-1], str(self.settings.resolve()))
        self.assertNotIn(self.secret, str(args))
        self.assertNotIn("LoadCredential", str(args))
        self.assertIsNone(kwargs["timeout"])
        if self.behaviour == "interrupted":
            self.active = True
            raise InterruptedError("fixture worker restarted")
        if self.behaviour == "client-failed":
            self.active = True
            return subprocess.CompletedProcess(args, 1)
        if self.behaviour == "no-child":
            return subprocess.CompletedProcess(args, 0)
        if self.behaviour == "launch-failed":
            return subprocess.CompletedProcess(args, 125)
        if self.behaviour == "unit-timed-out":
            (Path(args[-2]) / launcher.ATTEMPT_STARTED).touch()
            return subprocess.CompletedProcess(args, 1)
        return self.run_child(args)

    def run_model(self, behaviour="success", sleep=lambda _: None):
        self.behaviour = behaviour
        (self.state / "behaviour").write_text(behaviour)
        return launcher.model_run(self.settings, self.state, self.context, 4, self.root, run=self.run_systemctl, sleep=sleep)

    def discard(self):
        shutil.rmtree(launcher.attempt_path(self.state, 4))

    def test_runs_and_exports_one_verified_session_with_key_only_for_inference(self):
        result = self.run_model()
        self.assertEqual(result, launcher.ModelResult(ModelStatus.VERIFIED,
                                                      "Gateway responding. password=[redacted] Diagnosis complete."))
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

    def test_failed_systemd_run_client_waits_for_the_active_unit_before_recovery(self):
        private = launcher.attempt_path(self.state, 4)

        def finish_unit(seconds):
            self.assertEqual(seconds, 1)
            self.assertTrue(self.active)
            self.assertIsNone(launcher.read_receipt(private))
            self.assertFalse((private / launcher.ATTEMPT_STARTED).exists())
            self.run_child(self.transients[0])

        result = self.run_model("client-failed", sleep=finish_unit)
        self.assertEqual(result.status, ModelStatus.VERIFIED)
        self.assertEqual(launcher.read_receipt(private), result)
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

    def test_non_json_output_does_not_hide_a_provider_failure(self):
        status = self.run_model("provider-noise").status
        self.assertEqual(status, ModelStatus.PROVIDER_UNAVAILABLE)
        self.assertTrue(status.retryable)
        provider_error = b'{"type":"error","error":{"type":"provider.auth"}}'
        self.assertIs(launcher.classify(b'{"type":"tool_use"\n' + provider_error, 1), ModelStatus.UNVERIFIED)

    def test_sanitise_keeps_credential_labels_and_plain_diagnostics(self):
        text = f"API key; token expired. password={self.secret}"
        self.assertEqual(launcher.sanitise(text, self.secret), "API key; token expired. password=[redacted]")

    def test_quoted_json_credentials_and_receipt_fifo(self):
        diagnostic = json.dumps({"password": 'fixture-"escaped-value', "token": "another-value"})
        self.assertNotIn("value", launcher.sanitise(diagnostic, self.secret))
        private = launcher.attempt_path(self.state, 4)
        private.mkdir(parents=True)
        os.mkfifo(private / "result.json")
        self.assertEqual(launcher.read_receipt(private).status, ModelStatus.UNVERIFIED)

    def test_oversized_receipt_is_not_accepted(self):
        self.run_model()
        path = launcher.attempt_path(self.state, 4) / "result.json"
        path.write_text(json.dumps({"status": "verified", "answer": "x" * launcher.RECEIPT_LIMIT}))
        (path.parent / launcher.ATTEMPT_STARTED).write_bytes(hashlib.sha256(path.read_bytes()).digest())
        self.assertEqual(self.run_model().status, ModelStatus.UNVERIFIED)
        self.assertEqual(len(self.transients), 1)

    def test_receipt_answers_require_verified_status_and_text(self):
        private = launcher.attempt_path(self.state, 4)
        private.mkdir(parents=True)
        receipt = private / "result.json"
        for status, answer in ((ModelStatus.VERIFIED, 42), (ModelStatus.SYSTEMD_FAILED, "fixture")):
            with self.subTest(status=status, answer=answer):
                receipt.write_text(json.dumps({"status": status, "answer": answer}))
                (private / launcher.ATTEMPT_STARTED).write_bytes(hashlib.sha256(receipt.read_bytes()).digest())
                self.assertEqual(launcher.read_receipt(private), launcher.ModelResult(ModelStatus.UNVERIFIED))

    def test_non_ascii_answer_uses_same_byte_limit_for_write_and_read(self):
        answer = self.run_model("unicode").answer
        self.assertTrue(answer.startswith("é界"))
        self.assertLessEqual(len(answer.encode()), launcher.ANSWER_BYTES)
        receipt = (launcher.attempt_path(self.state, 4) / "result.json").read_bytes()
        self.assertIn("é界".encode(), receipt)
        self.assertLessEqual(len(receipt), launcher.RECEIPT_LIMIT)
        self.assertEqual(self.run_model().answer, answer)

    def test_unit_exit_without_a_claim_uses_the_same_recovery_as_a_launch_failure(self):
        status = self.run_model("no-child").status
        self.assertEqual(status, ModelStatus.SYSTEMD_FAILED)
        self.assertTrue(status.retryable)
        self.assertEqual(self.run_model().status, status)
        self.assertEqual(len(self.transients), 1)

    def test_failed_systemd_run_records_a_retryable_status(self):
        result = self.run_model("launch-failed")
        self.assertEqual(result.status, ModelStatus.SYSTEMD_FAILED)
        self.assertTrue(result.status.retryable)
        self.assertEqual(self.run_model(), result)
        self.assertEqual(len(self.transients), 1)

    def test_failed_systemctl_query_does_not_claim_or_write_a_receipt(self):
        self.systemctl_rc = 125
        with self.assertRaisesRegex(OSError, "Could not confirm model unit stopped"):
            self.run_model("launch-failed")
        private = launcher.attempt_path(self.state, 4)
        self.assertTrue(private.is_dir())
        self.assertFalse((private / launcher.ATTEMPT_STARTED).exists())
        self.assertIsNone(launcher.read_receipt(private))

    def test_a_started_unit_without_a_receipt_is_not_a_retryable_launch_failure(self):
        status = self.run_model("unit-timed-out").status
        self.assertEqual(status, ModelStatus.STOPPED)
        self.assertFalse(status.retryable)

    def test_worker_restarted_between_publish_and_launch_claims_the_attempt(self):
        private = launcher.attempt_path(self.state, 4)
        private.parent.mkdir()
        self.assertTrue(launcher.publish_attempt(private, self.context))
        result = self.run_model()
        self.assertEqual(result.status, ModelStatus.SYSTEMD_FAILED)
        self.assertFalse(self.transients)
        # If the original unit arrives late, it cannot run inference or overwrite the parent's receipt.
        with patch.object(launcher, "attempt") as inference:
            launcher.main(private, self.settings)
        inference.assert_not_called()
        self.assertEqual(launcher.read_receipt(private), result)

    def test_uncommitted_receipt_cannot_supply_an_answer_or_trigger_a_retry(self):
        private = launcher.attempt_path(self.state, 4)
        private.mkdir(parents=True)
        self.assertTrue(launcher.claim(private))
        for status in ("verified", "systemd_failed"):
            answer = "stray answer" if status == "verified" else None
            (private / "result.json").write_text(json.dumps({"status": status, "answer": answer}))
            self.assertEqual(launcher.recover(private), launcher.ModelResult(ModelStatus.UNVERIFIED))

    def test_accidental_result_file_in_the_model_home_does_not_replace_the_receipt(self):
        result = self.run_model("home-result")
        private = launcher.attempt_path(self.state, 4)
        self.assertEqual((private / "home/result.json").read_text(), "not a launcher receipt")
        self.assertEqual(result.status, ModelStatus.VERIFIED)
        self.assertEqual(launcher.read_receipt(private), result)

    def test_unexpected_attempt_error_leaves_an_unverified_receipt(self):
        directory = launcher.attempt_path(self.state, 4)
        directory.mkdir(parents=True)
        stderr = StringIO()
        with patch.object(launcher, "bounded", side_effect=RuntimeError(self.secret)), redirect_stderr(stderr):
            launcher.main(directory, self.settings)
        self.assertEqual(launcher.read_receipt(directory).status, ModelStatus.UNVERIFIED)
        self.assertNotIn(self.secret, stderr.getvalue())

    def test_installer_winning_the_race_after_claim_prevents_inference(self):
        private = launcher.attempt_path(self.state, 4)
        private.mkdir(parents=True)
        self.lease.__enter__.return_value.lock = launcher.LockState.HELD
        with patch.object(launcher, "attempt") as attempt:
            launcher.main(private, self.settings)
        attempt.assert_not_called()
        self.assertEqual(launcher.recover(private).status, ModelStatus.UNAVAILABLE)
        self.lease.__exit__.assert_called_once()

    def test_receipt_link_failure_logs_only_its_type(self):
        directory = launcher.attempt_path(self.state, 4)
        directory.mkdir(parents=True)
        stderr = StringIO()
        with (patch.object(launcher, "attempt", return_value=launcher.ModelResult(ModelStatus.UNVERIFIED)),
              patch.object(launcher.os, "link", side_effect=OSError(self.secret)), redirect_stderr(stderr)):
            launcher.main(directory, self.settings)
        self.assertEqual(stderr.getvalue(), "Engineer model receipt could not be written (OSError).\n")
        self.assertIsNone(launcher.read_receipt(directory))

    def test_invalid_context_does_not_publish_a_partial_attempt(self):
        self.context["notJson"] = object()
        with self.assertRaises(TypeError):
            self.run_model()
        self.assertFalse(launcher.attempt_path(self.state, 4).exists())
        self.assertFalse(self.transients)

    def test_launch_sweeps_stale_drafts_without_touching_recent_ones(self):
        private = launcher.attempt_path(self.state, 4)
        private.mkdir(parents=True)
        recent = private.parent / ".7-recent"
        recent.mkdir()
        for draft in (".4-stale", ".9-stale"):
            stale = private.parent / draft
            stale.mkdir()
            os.utime(stale, (0, 0))
        self.assertEqual(self.run_model().status, ModelStatus.SYSTEMD_FAILED)
        for draft in (".4-stale", ".9-stale"):
            stale = private.parent / draft
            self.assertFalse(stale.exists())
        self.assertTrue(recent.exists())

    def test_missing_key_and_project_config_are_detected_inside_attempt(self):
        settings = json.loads(self.settings.read_text())
        self.settings.write_text(json.dumps({**settings, "proxyKey": ""}))
        self.assertEqual(self.run_model().status, ModelStatus.UNAVAILABLE)
        self.discard()
        self.settings.write_text(json.dumps(settings))
        (self.state / ".claude").mkdir()
        self.assertEqual(self.run_model().status, ModelStatus.CONFLICT)
        self.assertFalse((self.state / "calls").exists())

    def test_unreadable_project_settings_count_as_a_conflict(self):
        with patch.object(Path, "resolve", return_value=self.state), patch.object(Path, "lstat", side_effect=PermissionError):
            self.assertTrue(launcher.project_config_conflict(self.state))

    def test_symlinked_state_checks_project_config_above_the_real_path(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            real = root / "project/state"
            real.mkdir(parents=True)
            (real.parent / ".opencode").mkdir()
            alias = self.state / "state-link"
            alias.symlink_to(real, target_is_directory=True)
            self.state = alias
            self.assertEqual(self.run_model().status, ModelStatus.CONFLICT)
            self.assertTrue(launcher.project_config_conflict(alias / "attempts/4/home"))

    @unittest.skipUnless(PINNED_CLI.is_file(), "needs the installed, pinned OpenCode")
    def test_pinned_harness_reports_loopback_connection_refusal_before_inference(self):
        choice = {"family": "codex", "model": "example-model", "effort": "medium"}
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as closed:
            closed.bind(("127.0.0.1", 0))  # Keep the address reserved, but do not listen.
            model = opencode_models({"proxy": {"port": closed.getsockname()[1]}}, choice, {"codex": [choice["model"]]})
            profile = self.state / "engineer-opencode.json"
            profile.write_text(json.dumps(engineer_install.model_profile(model, self.state / "app")))
            home = self.state / "home"
            home.mkdir(mode=0o700)
            try:
                result = subprocess.run([str(PINNED_CLI), "--standalone", "--log-level", "none", "run", "--format", "json",
                                         "--", "Diagnose this Engineer job."], cwd=home, capture_output=True, timeout=30,
                                        env={**launcher.harness_env(home, profile), PROXY_KEY_ENV: self.secret})
            except subprocess.TimeoutExpired as error:
                # The installed CLI may not complete this offline run. Do not ignore a terminal error event.
                if b'"type":"error"' not in (error.stdout or b""):
                    self.skipTest("pinned OpenCode emitted no error event within 30 seconds on closed loopback")
                self.assertIs(launcher.classify(error.stdout, 1), ModelStatus.PROVIDER_UNAVAILABLE)
                return
            events = [json.loads(line) for line in result.stdout.splitlines() if line.startswith(b"{")]
            errors = [event["error"] for event in events if event["type"] == "error"]
            self.assertTrue(errors)
            # The pinned arm64 transport can report an untyped failure on a closed port.
            # Only an explicit provider error is sufficient evidence for automatic replay.
            if all(e["type"] == "unknown" and e.get("message") == "Transport: Out of memory" for e in errors):
                self.assertIs(launcher.classify(result.stdout, result.returncode), ModelStatus.UNVERIFIED)
            else:
                self.assertIs(launcher.classify(result.stdout, result.returncode), ModelStatus.PROVIDER_UNAVAILABLE)

    @unittest.skipUnless(PINNED_CLI.is_file(), "needs the installed, pinned OpenCode")
    def test_pinned_harness_recognises_rendered_agent_and_limits(self):
        with TemporaryDirectory(dir=self.state) as directory:
            private = Path(directory)
            profile = self.state / "engineer-opencode.json"
            env = launcher.harness_env(private, profile)
            result = subprocess.run([str(PINNED_CLI), "--standalone", "debug", "config"], cwd=private,
                                    env=env, capture_output=True, timeout=15, check=False)
            self.assertEqual(result.returncode, 0)
            document, = [source["info"] for source in json.loads(result.stdout) if source.get("path") == str(profile)]
            self.assertEqual(document["agents"][MODEL_AGENT]["steps"], MODEL_STEPS)
            self.assertEqual(document["tool_output"], engineer_install.TOOL_OUTPUT)
            self.assertEqual(document["shell"], str(self.shell))
            self.assertEqual(document["default_agent"], MODEL_AGENT)
            self.assertEqual(document["permissions"], engineer_install.MODEL_PERMISSIONS)
            self.assertEqual(document["plugins"], [])
            self.assertIn(document.get("mcp"), (None, {"servers": {}}))  # The pinned CLI omits empty MCP settings.
            self.assertEqual((document["update"], document["snapshots"]), ("disable", False))
            # Import an empty fixture session, then exercise the pinned export without a provider call.
            sid = "ses_example123"
            fixture = private / "session.json"
            fixture.write_text(json.dumps({"info": {
                "id": sid, "projectID": "global", "location": {"directory": directory}, "title": "Fixture",
                "time": {"created": 1, "updated": 1}, "model": self.expected_model, "cost": 0,
                "tokens": {"input": 0, "output": 0, "reasoning": 0, "cache": {"read": 0, "write": 0}},
            }, "messages": []}))
            cli = [str(PINNED_CLI), "--standalone", "session"]
            imported = subprocess.run([*cli, "import", str(fixture)], cwd=private, env=env, capture_output=True, timeout=15)
            self.assertEqual(imported.returncode, 0, imported.stderr.decode())
            exported = subprocess.check_output([*cli, "export", sid, "--sanitize"], cwd=private, env=env, timeout=15)
            self.assertEqual(json.loads(exported)["info"]["model"], self.expected_model)


if __name__ == "__main__":
    unittest.main()
