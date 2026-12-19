#!/usr/bin/env python3
"""Exercise the durable worker with a private fake OpenCode executable."""

import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import engineer  # noqa: E402
import engineer_jobs as jobs  # noqa: E402


STUB = r'''
import json, os, subprocess, sys, time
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
    context = json.loads(attachment.read_text())
    assert context["target"] and context["operatorRequest"] is None
    assert key.encode() not in subprocess.check_output([config["shell"], "-c", "env"])
    if mode == "timeout":
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
        (fixture / "child.pid").write_text(str(child.pid))
        time.sleep(120)
    if mode in {"provider", "provider-after-tool"}:
        if mode == "provider-after-tool":
            print(json.dumps({"type": "tool_use", "sessionID": sid}))
        print(json.dumps({"type": "error", "sessionID": sid, "error": {"type": "provider.auth", "response": {"secret": key}}}))
        sys.exit(1)
    print(json.dumps({"type": "text", "sessionID": sid, "part": {"text": key}}))
    print(json.dumps({"type": "step_finish", "sessionID": sid, "part": {"reason": "stop"}}))
    if mode == "fix":
        (fixture / "healthy").touch()
else:
    assert {"session", "export", "--sanitize"} <= set(args) and key is None
    model = {"providerID": "openai-proxy", "id": "example-model", "variant": "medium"}
    print(json.dumps({"info": {"id": sid if mode != "wrong-session" else "ses_wrong", "model": model}}))
'''


class Fleet:
    def __init__(self, path):
        self.path = path
        subspace = {"checkout": None, "ref": "a" * 40}
        self.config = engineer.EngineerConfig(path, str(path / "fleet.json"), 15, {"channel": "#example-engineering"},
                                              subspace, (engineer.GATEWAY,), (), {"subspace": subspace},
                                              "openai-proxy/example-model#medium", 8317)
        self.scans = 0

    def scan(self):
        self.scans += 1
        healthy = (self.path / "healthy").exists()
        fault = engineer.Fault(engineer.GATEWAY, "stopped", "gateway did not settle", engineer.Action.ESCALATE)
        return engineer.ScanResult({engineer.GATEWAY: healthy}, {"gateway endpoint": healthy, "IRC": True}, True,
                                   {engineer.GATEWAY: fault} if not healthy else {})

    def installer_lock(self):
        return engineer.LockState.FREE

    def reapply_busy(self):
        return False

    def root(self, *args, **kwargs):
        assert "--output-fields=MESSAGE_ID,PRIORITY" in args
        return type("Result", (), {"returncode": 0, "stdout": json.dumps({"MESSAGE_ID": "b" * 32})})()


class JobsTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)
        self.fleet = Fleet(self.path)
        self.lock = (self.path / "check.lock").open("a")
        self.addCleanup(self.lock.close)
        self.cli = self.path / "opencode"
        self.cli.write_text(f"#!{sys.executable}\n" + STUB)
        self.cli.chmod(0o700)
        self.template = self.path / "template.json"
        self.template.write_text(json.dumps({"model": self.fleet.config.model, "providers": {"openai-proxy": {
            "package": "@opencode/ai/providers/openai-compatible/responses",
            "settings": {"baseURL": "http://127.0.0.1:8317/v1", "apiKey": "{env:CLIPROXYAPI_API_KEY}"},
            "models": {"example-model": {"name": "example-model"}},
        }}}))
        self.key = self.path / "proxy-key"
        self.secret = "synthetic-example-provider-secret"
        self.key.write_text(self.secret + "\n")
        self.now = 1000
        self.open_db()

    def open_db(self):
        self.db = sqlite3.connect(self.path / "engineer.sqlite3")
        self.addCleanup(self.db.close)
        self.engineer = engineer.Engineer(self.db, self.fleet, self.fleet.config, clock=lambda: self.now)

    def rows(self, sql):
        return self.db.execute(sql).fetchall()

    def enqueue(self):
        fault = self.fleet.scan().faults[engineer.GATEWAY]
        with self.db:
            self.engineer.novel_fault(fault)

    def step(self, mode="fix", timeout=5):
        (self.path / "behaviour").write_text(mode)
        jobs.work_step(self.engineer, self.lock, engineer.report_line,
                       lambda config, context: jobs.model_run(config, context, cli=self.cli, template=self.template,
                                                             credential=self.key, timeout=timeout,
                                                             terminate=lambda pid: subprocess.run(
                                                                 ["/usr/bin/kill", "-KILL", "--", f"-{pid}"], check=True)))

    def calls(self):
        calls = self.path / "calls"
        return [json.loads(line) for line in calls.read_text().splitlines()] if calls.exists() else []

    def test_fault_episode_dedupes_and_verifies_by_rescan(self):
        self.enqueue()
        self.enqueue()
        self.assertEqual(self.rows("SELECT count(*) FROM model_jobs"), [(1,)])
        count = self.fleet.scans
        self.step()
        self.assertEqual(self.fleet.scans - count, 2)
        self.assertEqual(self.rows("SELECT state, attempts, closed FROM model_jobs"), [("done", 1, 1)])
        outcome, report = self.rows("SELECT outcome, message FROM runs JOIN reports ON id=run")[0]
        self.assertEqual(outcome, "restored")
        self.assertIn("model session verified", report)
        self.assertEqual([call["hasKey"] for call in self.calls()], [True, False])
        self.assertNotIn(self.secret, json.dumps(self.calls()))
        self.assertNotIn(self.secret.encode(), (self.path / "engineer.sqlite3").read_bytes())
        self.assertNotIn(self.secret, report)
        self.assertEqual(list(self.path.glob("model-*")), [])
        (self.path / "healthy").unlink()
        self.enqueue()
        self.assertEqual(self.rows("SELECT count(*) FROM model_jobs"), [(2,)])

    def test_operator_request_ids_are_durable_and_not_public_reports(self):
        with self.db:
            first = jobs.enqueue_request(self.db, "request-1", "Why is this captain offline?", engineer.GATEWAY)
        self.db.close()
        self.open_db()
        self.assertEqual(jobs.enqueue_request(self.db, "request-1", "Why is this captain offline?", engineer.GATEWAY), first)
        with self.assertRaises(ValueError):
            jobs.enqueue_request(self.db, "request-1", "Different request")
        self.db.commit()
        jobs.work_step(self.engineer, self.lock, engineer.report_line, lambda *_: ("model unavailable", True))
        self.assertEqual(self.rows("SELECT count(*) FROM reports"), [(0,)])
        self.assertEqual(self.rows("SELECT result FROM model_jobs"), [("model unavailable",)])

    def test_prelaunch_rescan_skips_recovered_fault(self):
        self.enqueue()
        (self.path / "healthy").touch()
        self.step()
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.rows("SELECT state, attempts, closed FROM model_jobs"), [("done", 0, 1)])

    def test_missing_credential_and_template_leave_d1_checks_running(self):
        self.enqueue()
        self.key.unlink()
        self.step()
        self.template.unlink()
        self.now += jobs.BACKOFF[0]
        self.step()
        self.assertEqual(self.rows("SELECT result, state, attempts FROM model_jobs"), [("model unavailable", "queued", 2)])
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.rows("SELECT count(*) FROM reports"), [(2,)])

    def test_provider_backoff_then_hold_survives_restart(self):
        self.enqueue()
        self.step("provider")
        self.assertEqual(self.rows("SELECT state, due FROM model_jobs"), [("queued", 1300)])
        self.db.close()
        self.open_db()
        self.now = 1299
        self.step("provider")
        self.assertEqual(len(self.calls()), 1)
        for self.now in (1300, 2200, 5800, 10000):
            self.step("provider")
        self.assertEqual(len(self.calls()), 4)
        self.assertEqual(self.rows("SELECT state, attempts, result FROM model_jobs"), [("held", 4, "model provider unavailable")])

    def test_provider_error_after_tool_activity_is_not_safe_to_retry(self):
        self.enqueue()
        self.step("provider-after-tool")
        self.assertEqual(self.rows("SELECT result, state FROM model_jobs"), [("model result unverified", "held")])

    def test_restart_reconciles_running_receipt_without_replay(self):
        self.enqueue()
        self.db.execute("UPDATE model_jobs SET state='running', attempts=1, started=1000")
        self.db.commit()
        self.db.close()
        self.open_db()
        self.step()
        self.step()
        self.assertEqual(self.calls(), [])
        self.assertEqual(self.rows("SELECT state, attempts, result FROM model_jobs"),
                         [("held", 1, "model attempt interrupted; not replayed")])
        self.assertEqual(self.rows("SELECT count(*) FROM reports"), [(1,)])

    def test_session_claim_is_not_a_repair_and_export_must_match(self):
        for mode, expected in (("no-change", "model session verified"), ("wrong-session", "model result unverified")):
            with self.subTest(mode=mode):
                self.enqueue()
                self.step(mode)
                self.assertEqual(self.rows("SELECT result, state FROM model_jobs ORDER BY id DESC LIMIT 1"), [(expected, "held")])
                with self.db:
                    self.db.execute("UPDATE model_jobs SET closed=1")
        self.assertEqual(self.rows("SELECT DISTINCT outcome FROM runs"), [("unresolved",)])

    def test_deadline_kills_process_group_including_child(self):
        self.enqueue()
        self.step("timeout", timeout=1)
        self.assertEqual(self.rows("SELECT state, result FROM model_jobs"), [("held", "model deadline exceeded")])
        pid = int((self.path / "child.pid").read_text())
        proc = Path(f"/proc/{pid}/stat")
        for _ in range(50):
            try:
                if proc.read_text().rsplit(")", 1)[1].split()[0] in {"Z", "X"}:
                    break
            except FileNotFoundError:
                break
            time.sleep(.02)
        else:
            os.kill(pid, 9)
            self.fail("OpenCode child was left running after its deadline")

    def test_model_does_not_hold_health_pass_lock_and_claim_is_durable(self):
        self.enqueue()

        def invoke(*_):
            with (self.path / "check.lock").open("a") as health, jobs.pass_lock(health) as acquired:
                self.assertTrue(acquired)
            with sqlite3.connect(self.path / "engineer.sqlite3") as db:
                self.assertEqual(db.execute("SELECT state, attempts FROM model_jobs").fetchall(), [("running", 1)])
                self.assertTrue(jobs.conflicts(db, engineer.Fault(engineer.GATEWAY, "failed", "unit stopped",
                                                                  engineer.Action.RESTART)))
                self.assertFalse(jobs.conflicts(db, engineer.Fault(engineer.PROXY, "failed", "unit stopped",
                                                                   engineer.Action.RESTART)))
            return "model unavailable", True

        jobs.work_step(self.engineer, self.lock, engineer.report_line, invoke)


if __name__ == "__main__":
    unittest.main()
