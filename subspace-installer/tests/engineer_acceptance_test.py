#!/usr/bin/env python3
"""Dry runs of tests/engineer_acceptance.sh against stubbed systemctl, sudo, nft, runuser and friends."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parent / "engineer_acceptance.sh"
GATEWAY = "subspace-fleet-gateway.service"
SECRETS = ("vm-private-host", "10.20.30.40", "hunter2-synthetic", "user:tok@", "private-officer", "operator-person")

# One stub for every command, dispatched on its name. Its state lives in files under $STUB_STATE.
STUB = r'''#!/usr/bin/env python3
import json, os, sqlite3, sys
from pathlib import Path
name, args, state = Path(sys.argv[0]).name, sys.argv[1:], Path(os.environ["STUB_STATE"])
with (state / "calls").open("a") as calls:
    calls.write(" ".join([name, *args]) + "\n")
db = lambda: sqlite3.connect(os.environ["STUB_DB"])
leak = "vm-private-host 10.20.30.40 password=hunter2-synthetic https://user:tok@git.example.com private-officer"
if name == "id":
    print(0)
elif name == "hostname":
    print("vm-private-host")
elif name == "systemctl":
    if args[0] == "stop":
        (state / "stopped").write_text("1")
    elif args[0] == "is-active":
        polls = state / "polls"
        polls.write_text(str(int(polls.read_text() or 0) + 1) if polls.exists() else "1")
        if (state / "stopped").exists() and int(polls.read_text()) < 2:
            sys.exit(3)
        Path(os.environ["STUB_SETTINGS"]).chmod(0o640)  # the Engineer's repair
    elif args[0] == "show":
        print("ActiveState=active\nUnitFileState=enabled\nActiveEnterTimestampMonotonic=5000000\nLoadState=loaded")
    elif args[0] == "list-unit-files":
        print("subspace-fleet-engineer.service enabled enabled\nsubspace-fleet-gateway.service enabled enabled")
elif name == "loginctl":
    print("3 1000 operator-person seat0" if args[0] == "list-sessions" else 9000000)
elif name == "curl":
    print(200, end="")
elif name == "runuser":
    if any(a.endswith("engineer.py") for a in args):
        print(json.dumps({"lastRun": leak}))
    elif any(a.endswith("engineer_inventory.py") for a in args):
        print(json.dumps({"fleet": "example", "components": {}, "evidence": [leak]}))
elif name == "getent":
    print({"passwd": "root:x:0:0\nss-fleet-engineer:x:990:990\nss-private-officer:x:991:991\noperator-person:x:1000:1000",
           "group": "root:x:0:\nss-fleet-repos:x:992:ss-private-officer"}[args[0]])
elif name == "sudo":
    print(f"User {args[-1]} may run: " + ("(ALL : ALL) NOPASSWD: ALL" if args[-1] == "ss-fleet-engineer" else "nothing"))
elif name == "nft":
    if args[:2] == ["delete", "table"]:
        with db() as conn:
            conn.execute("UPDATE reports SET state='sent'")
    elif args[:2] == ["add", "rule"]:
        with db() as conn:
            conn.execute("INSERT INTO runs VALUES (8, 'subspace-fleet-gateway.service', 9999999999, 'inactive', "
                         "'service stopped', 'restart', '{}', 'restored')")
            conn.execute("INSERT INTO reports VALUES (8, 'Engineer #8 restored', 'queued')")
elif name == "install.sh":
    with db() as conn:
        conn.execute("INSERT OR REPLACE INTO status VALUES ('reinstalled', '1')")
    if os.environ.get("STUB_SUDOERS_DRIFT"):
        Path(os.environ["STUB_SUDOERS"]).write_text("changed\n")
'''


class AcceptanceDryRun(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.bin, self.state, self.etc, self.out = root / "bin", root / "stub", root / "etc", root / "evidence"
        for path in (self.bin, self.state, self.etc, root / "engineer", root / "app/lib"):
            path.mkdir(parents=True)
        stub = self.bin / "stub"
        stub.write_text(STUB)
        stub.chmod(0o755)
        for name in ("id", "hostname", "systemctl", "loginctl", "curl", "runuser", "getent", "sudo", "nft",
                     "install.sh"):
            (self.bin / name).symlink_to(stub)
        self.db = root / "engineer/engineer.sqlite3"
        with sqlite3.connect(self.db) as db:
            db.executescript("""
                CREATE TABLE runs (id INTEGER PRIMARY KEY, target TEXT, started INTEGER, observed TEXT, cause TEXT,
                                   action TEXT, verification TEXT, outcome TEXT);
                CREATE TABLE retry (target TEXT, action TEXT, attempts INTEGER, after INTEGER, outcome TEXT);
                CREATE TABLE reports (run INTEGER PRIMARY KEY, message TEXT, state TEXT);
                CREATE TABLE status (key TEXT PRIMARY KEY, value TEXT);""")
            db.execute("INSERT INTO runs VALUES (7, ?, 9999999999, 'inactive', 'c', 'reapply', '{}', 'restored')",
                       (GATEWAY,))
            db.execute("INSERT INTO status VALUES ('lastPass', ?)",
                       (json.dumps({"checks": {"officer request": True}}),))
        self.settings = self.etc / "stargate.json"
        self.settings.write_text(json.dumps({"dataDirectory": str(root / "gateway"), "dashboard": True}))
        self.settings.chmod(0o640)
        (self.etc / "fleet.json").write_text(json.dumps({
            "rearAdmiral": {"id": "private-officer"}, "captains": [{"id": "example-captain"}],
            "operatorUsers": ["operator-person"], "api": {"url": "https://api.example.com"}}))
        (self.etc / "engineer.json").write_text(json.dumps({
            "stateDir": str(root / "engineer"), "irc": {"port": 6697, "account": "example-engineer"}}))
        (root / "app/lib/engineer_inventory.py").write_text("")
        self.marker = root / "disposable"
        self.marker.write_text("")
        self.sudoers = root / "sudoers"
        self.sudoers.write_text("ss-fleet-engineer ALL=(ALL:ALL) NOPASSWD: ALL\n")
        self.env = {**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}", "STUB_STATE": str(self.state),
                    "STUB_DB": str(self.db), "STUB_SETTINGS": str(self.settings), "STUB_SUDOERS": str(self.sudoers),
                    "ENGINEER_ACCEPTANCE_ETC": str(self.etc), "ENGINEER_ACCEPTANCE_APP": str(root / "app"),
                    "ENGINEER_ACCEPTANCE_INSTALLER": str(self.bin / "install.sh"),
                    "ENGINEER_ACCEPTANCE_MARKER": str(self.marker), "ENGINEER_ACCEPTANCE_OUT": str(self.out),
                    "ENGINEER_ACCEPTANCE_SUDOERS": str(self.sudoers), "ENGINEER_ACCEPTANCE_POLL": "0"}

    def tearDown(self):
        self.temp.cleanup()

    def run_script(self, *args, env=None):
        done = subprocess.run(["bash", str(SCRIPT), *args], env={**self.env, **(env or {})}, capture_output=True,
                              text=True, timeout=60)
        evidence = next(self.out.iterdir(), None) if self.out.exists() else None
        return done, evidence

    def calls(self):
        return (self.state / "calls").read_text() if (self.state / "calls").exists() else ""

    def assert_redacted(self, evidence):
        text = "\n".join(path.read_text() for path in evidence.rglob("*") if path.is_file())
        names = " ".join(str(path.relative_to(evidence)) for path in evidence.rglob("*"))
        for secret in SECRETS:
            self.assertNotIn(secret, text)
            self.assertNotIn(secret, names)
        self.assertIn("ss-fleet-engineer", text)
        self.assertNotIn(".terms", " ".join(path.name for path in evidence.rglob("*")))
        return text

    def passed(self, *args, env=None):
        done, evidence = self.run_script(*args, "--minutes", "1", env=env)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertIn(f"Evidence: {evidence}", done.stdout)
        self.assertEqual((evidence / "outcome.txt").read_text(), "passed\n")
        self.assertEqual(evidence.stat().st_mode & 0o777, 0o700)
        return evidence, self.assert_redacted(evidence)

    def test_destructive_steps_need_yes_and_a_disposable_vm(self):
        done, evidence = self.run_script("break-gateway")
        self.assertEqual(done.returncode, 1)
        self.assertIn("pass --yes", done.stderr)
        self.marker.unlink()
        done, evidence = self.run_script("reinstall", "--yes")
        self.assertIn("not marked disposable", done.stderr)
        self.assertIsNone(evidence)
        self.assertNotIn("systemctl", self.calls())
        done, _ = self.run_script("inventory")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(self.run_script("unknown")[0].returncode, 2)

    def test_break_gateway_waits_for_the_engineer_and_collects_its_record(self):
        evidence, text = self.passed("break-gateway", "--yes")
        calls = self.calls()
        self.assertIn(f"systemctl stop -- {GATEWAY}", calls)
        self.assertGreaterEqual(calls.count("systemctl is-active"), 2, "polled until restored")
        self.assertEqual(self.settings.stat().st_mode & 0o777, 0o640)
        self.assertIn("restored", (evidence / "engineer-runs.jsonl").read_text())
        self.assertIn("passed after", text)
        self.assertIn("<ip>", text)
        self.assertIn("password=<redacted>", text)
        self.assertIn("chmod 0600", (evidence / "commands.tsv").read_text())

    def test_break_gateway_times_out_when_nothing_repairs_it(self):
        with sqlite3.connect(self.db) as db:
            db.execute("DELETE FROM runs")
        done, evidence = self.run_script("break-gateway", "--yes", "--minutes", "0")
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("failed", (evidence / "outcome.txt").read_text())
        self.assertIn("timed out", (evidence / "log.txt").read_text())

    def test_after_reboot_checks_the_boot_start_then_breaks_the_gateway(self):
        evidence, text = self.passed("after-reboot", "--yes")
        self.assertIn("Engineer started at boot", text)
        self.assertIn(f"systemctl stop -- {GATEWAY}", self.calls())

    def test_reinstall_compares_accounts_units_sudo_and_state(self):
        evidence, text = self.passed("reinstall", "--yes")
        self.assertIn("install.sh upgrade --config", self.calls())
        self.assertIn("sudo -n -l -U ss-fleet-engineer", self.calls())
        self.assertIn("reinstall checks: passed", text)
        self.assertEqual((evidence / "before/sudoers").read_text(), (evidence / "after/sudoers").read_text())
        subprocess.run(["rm", "-rf", str(evidence)], check=True)
        done, evidence = self.run_script("reinstall", "--yes", env={"STUB_SUDOERS_DRIFT": "1"})
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("sudoers drop-in changed", (evidence / "log.txt").read_text())
        self.assertIn("failed", (evidence / "outcome.txt").read_text())

    def test_queued_report_blocks_irc_then_sees_one_send(self):
        evidence, text = self.passed("queued-report", "--yes")
        calls = self.calls()
        self.assertIn("nft add rule inet engineer_acceptance out meta skuid ss-fleet-engineer tcp dport 6697 reject",
                      calls)
        self.assertIn("nft delete table inet engineer_acceptance", calls)
        self.assertIn("report 8 queued, then sent exactly once", text)

    def test_inventory_saves_the_json(self):
        evidence, text = self.passed("inventory")
        self.assertEqual(json.loads((evidence / "inventory.json").read_text())["fleet"], "example")


if __name__ == "__main__":
    unittest.main()
