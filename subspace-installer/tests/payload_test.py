"""Host integration: target locking, SSH argument handling and setup completion."""

from contextlib import suppress
import io
import json
import os
from pathlib import Path
import pty
import shutil
import signal
import subprocess
import sys
import tarfile
import threading
import time
import unittest

from payload_fixtures import BSDTAR, LOCKDOWN_ID, PayloadFixture, receiver_tools

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "vm"))
import fleet_setup  # noqa: E402


class PayloadTests(PayloadFixture):
    def assert_failed_producer_changes_nothing(self, archive, name, real):
        archive()
        before = self.sent_record.read_bytes()
        # A tar that writes a complete, readable archive and then reports failure.
        wrapper = self.tools / name
        wrapper.unlink(missing_ok=True)
        wrapper.write_text(f"#!/bin/sh\n'{real}' \"$@\"\nexit 3\n")
        wrapper.chmod(0o755)
        self.tracked.write_text("never installed\n")
        archive(fails=True)
        self.assertFalse(self.capture.exists(), "nothing reaches the VM")
        self.assertEqual(self.sent_record.read_bytes(), before)

    def test_a_failed_tar_leaves_the_installed_payload_and_record(self):
        self.assert_failed_producer_changes_nothing(self.archive, "tar", shutil.which("tar"))

    def two_runs_against_one_target(self, powershell=False, path=None):
        """Run A spools its payload and stalls there; run B, a complete invocation against the same target, waits
        before it reads the target or touches the VM, then finishes once A has."""
        if powershell:
            self.powershell_host()
        spooling, release = self.work / "a.spooling", self.work / "a.release"
        logs, runs = {name: self.work / f"{name}.ssh" for name in "ab"}, {}
        try:
            for name in "ab":
                command, env = self.archive_command(powershell=powershell)
                env["FIXTURE_SSH_LOG"] = str(logs[name])
                if path:
                    env["PATH"] = os.pathsep.join([str(self.tools), path])
                if name == "a":
                    env.update(FIXTURE_SPOOL_STARTED=str(spooling), FIXTURE_SPOOL_RELEASE=str(release))
                runs[name] = subprocess.Popen(command, cwd=self.work, env=env, stdout=subprocess.PIPE,
                                              stderr=subprocess.PIPE, text=True)
                deadline = time.monotonic() + 30
                while name == "a" and not spooling.exists():
                    if runs["a"].poll() is not None:
                        self.fail(f"run A ended before spooling: {runs['a'].communicate()}")
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(.05)
            time.sleep(2)
            self.assertIsNone(runs["b"].poll(), "run B ended while run A held the target")
            self.assertFalse(logs["b"].exists(), "run B reached the VM while run A held the target")
            release.touch()
            output = {name: runs[name].communicate(timeout=60) for name in "ab"}
            for name in "ab":
                self.assertEqual(runs[name].returncode, 0, output[name])
            self.assertIn("Waiting for another installer run against target 'example' to finish.", output["b"][0])
            self.assertTrue(logs["b"].read_text(), "run B ran once run A had finished")
        finally:
            release.touch()
            for run in runs.values():
                if run.poll() is None:
                    run.kill()
                    run.communicate()

    def test_a_second_bash_run_waits_for_the_first_with_flock(self):
        if not shutil.which("flock"):
            self.skipTest("needs util-linux flock")
        self.two_runs_against_one_target()

    def test_a_second_bash_run_waits_for_the_first_with_perl_where_there_is_no_flock(self):
        if not shutil.which("perl"):
            self.skipTest("needs Perl")
        # Every tool on PATH but flock, as on macOS.
        tools = self.work / "no-flock"
        tools.mkdir()
        for folder in os.environ["PATH"].split(os.pathsep):
            for program in Path(folder).glob("*") if Path(folder).is_dir() else ():
                if program.name != "flock" and not (tools / program.name).exists() and os.access(program, os.X_OK):
                    (tools / program.name).symlink_to(program)
        self.two_runs_against_one_target(path=str(tools))

    @unittest.skipUnless(shutil.which("pwsh"), "needs PowerShell (pwsh)")
    @unittest.skipUnless(BSDTAR and os.name == "posix", "needs bsdtar and the POSIX SSH fixture")
    def test_a_second_powershell_run_waits_for_the_first(self):
        self.two_runs_against_one_target(powershell=True)

    def test_a_failed_artifact_is_reported_after_the_lockdown_is_confirmed(self):
        # Setup finished, but could not gather the shared IRC server's CA: both hosts confirm the lockdown first,
        # then report the artifact, and finish nothing from the results.
        self.results_bundle({"summary.env": f"SUBSPACE_LOCKDOWN=1\nSUBSPACE_LOCKDOWN_ID={LOCKDOWN_ID}\n",
                             "audit.txt": "fixture audit\n", "audit.exit": "0\n",
                             "artifact-errors.txt": "ca.pem: fixture CA unavailable\n"})
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            with self.subTest(powershell=powershell):
                if powershell:
                    self.powershell_host()
                (self.vm / "lockdown-confirmed").unlink(missing_ok=True)
                (self.home / "targets/example/ca.pem").unlink(missing_ok=True)
                command, env = self.archive_command(powershell=powershell)
                run = subprocess.run(command, cwd=self.work, env=env, capture_output=True, text=True, timeout=60)
                self.assertNotEqual(run.returncode, 0)
                self.assertTrue((self.vm / "lockdown-confirmed").exists(), run.stdout + run.stderr)
                self.assertIn("ca.pem: fixture CA unavailable", run.stdout + run.stderr)
                self.assertIn("the lockdown is confirmed, but it could not gather", run.stdout + run.stderr)
                self.assertFalse((self.home / "targets/example/ca.pem").exists())
                # The summary is the shared IRC server's one commit point: gone before anything is replaced, and
                # published only once its CA is, so no fleet discovers a server it cannot verify.
                self.assertFalse((self.home / "targets/example/summary.env").exists())

    def test_confirming_lockdown_precedes_corrupt_results_and_a_failed_summary_publish(self):
        summary = self.home / "targets/example/summary.env"
        confirmation = self.vm / "lockdown-confirmed"
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            if powershell:
                self.powershell_host()
            for broken in ("archive", "summary"):
                with self.subTest(powershell=powershell, broken=broken):
                    confirmation.unlink(missing_ok=True)
                    self.results_bundle({"summary.env": f"SUBSPACE_LOCKDOWN=1\nSUBSPACE_LOCKDOWN_ID={LOCKDOWN_ID}\n"})
                    if broken == "archive":
                        self.results.write_bytes(b"not a gzip archive")
                    else:
                        summary.mkdir()
                    command, env = self.archive_command(powershell=powershell)
                    log = self.work / "confirmation.ssh"
                    log.unlink(missing_ok=True)
                    env["FIXTURE_SSH_LOG"] = str(log)
                    result = subprocess.run(command, cwd=self.work, env=env, capture_output=True, text=True, timeout=60)
                    output = result.stdout + result.stderr
                    self.assertNotEqual(result.returncode, 0, output)
                    if broken == "summary":
                        # A summary that cannot give way to the publishing marker stops the run before setup.
                        summary.rmdir()
                        self.assertIn("summary.env", output)
                        self.assertFalse(log.exists() and "sudo -n bash /root/" in log.read_text(), output)
                        self.assertFalse(confirmation.exists())
                        continue
                    self.assertEqual(confirmation.read_text(), LOCKDOWN_ID, output)
                    commands = log.read_text()
                    self.assertLess(commands.index(f"lockdown confirm-id {LOCKDOWN_ID}"), commands.index("/result.tgz"))
                    self.assertLess(commands.index(f"lockdown confirm-id {LOCKDOWN_ID}"), commands.index("rm -rf"))

    def test_bad_receipt_leaves_the_archive_and_upload_untouched(self):
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            with self.subTest(powershell=powershell):
                if powershell:
                    self.powershell_host()
                self.confirmation = "invalid"
                command, env = self.archive_command(powershell=powershell)
                log = self.work / "invalid-receipt.ssh"
                log.unlink(missing_ok=True)
                env["FIXTURE_SSH_LOG"] = str(log)
                result = subprocess.run(command, cwd=self.work, env=env, capture_output=True, text=True, timeout=60)
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn("Invalid lockdown confirmation receipt", result.stdout + result.stderr)
                for forbidden in ("/result.tgz", "rm -rf", "lockdown confirm-id "):
                    self.assertNotIn(forbidden, log.read_text())
                self.assertFalse((self.home / "targets/example/summary.env").exists())

    def test_local_demo_retry_can_resume_a_partially_published_profile(self):
        source = (Path(__file__).resolve().parents[2] / "install.sh").read_text()
        helpers = (source[source.index("read_local_demo_profile() {"):source.index("local_demo_forward() {")] +
                   source[source.index("finish_local_demo() {"):source.index('\n}\n', source.index("finish_local_demo() {")) + 2])
        state, profile = self.work / "demo-state", self.work / "demo-profile"
        state.mkdir()
        profile.mkdir()
        (state / "local-demo-port").write_text("23456\n")
        (profile / "connection.json").mkdir()  # Publication stops on its final profile write.
        (state / "local-demo-profile").write_text(f"{profile}\n")  # The legacy profile was only partly written.
        receipt = self.work / "demo-result.json"
        receipt.write_text(json.dumps({"address": "100.64.0.1", "controlCA": "fixture", "fleetCA": "fixture"}))
        entry = r'''
state=$1 profile=$2 receipt=$3
desktop_dir() { printf '%s' "$profile"; }
have_python() { :; }; write_fleet_universe() { :; }; say() { :; }; note() { :; }
local_demo_forward() { [ "${FAIL_FORWARD:-0}" = 0 ]; }
write_private() { local dest=$1; shift 2; "$@" > "$dest"; }
die() { echo "$*" >&2; exit 1; }
'''
        inspected = subprocess.run(["bash", "-euc", entry + helpers + '\nread_local_demo_profile\nprintf "%s" "$demo_state"',
                                    "fixture", state, profile, receipt], capture_output=True, timeout=5, check=True)
        self.assertEqual(inspected.stdout, b"publishing")
        argv = ["bash", "-euc", entry + helpers + '\ncheck_local_demo_profile\nfinish_local_demo "$receipt"',
                "fixture", state, profile, receipt]
        failed = subprocess.run(argv, capture_output=True, timeout=5)
        self.assertNotEqual(failed.returncode, 0, failed.stderr)
        self.assertEqual((state / "local-demo-profile").read_text(), f"publishing\n{profile}\n")
        self.assertTrue((profile / "embedded-network.json").exists())
        (profile / "connection.json").rmdir()
        failed_forward = subprocess.run(argv, env={**os.environ, "FAIL_FORWARD": "1"}, capture_output=True, timeout=5)
        self.assertNotEqual(failed_forward.returncode, 0, failed_forward.stderr)
        self.assertEqual((state / "local-demo-profile").read_text(), f"publishing\n{profile}\n")
        retried = subprocess.run(argv, capture_output=True, timeout=5)
        self.assertEqual(retried.returncode, 0, retried.stderr)
        self.assertEqual((state / "local-demo-profile").read_text(), f"ready\n{profile}\n")
        self.assertTrue((profile / "connection.json").is_file())
        (state / "local-demo-profile").write_text(f"{profile}\n")
        inspected = subprocess.run(["bash", "-euc", entry + helpers + '\nread_local_demo_profile\nprintf "%s" "$demo_state"',
                                    "fixture", state, profile, receipt], capture_output=True, timeout=5, check=True)
        self.assertEqual(inspected.stdout, b"ready")

    def test_a_failure_before_the_lockdown_reports_it_and_removes_the_upload(self):
        secret = self.work / "database-url"
        secret.write_text("postgresql://fixture:secret@db.example.com/subspace\n")
        secret.chmod(0o600)
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            if powershell:
                self.powershell_host()
            # A normal failure is finished; with SSH 255, the same receipt could belong to a receiver still waiting.
            for case, lost, receipt in (("setup failed before its lockdown", False, "none"),
                                        ("apply failed and stopped", False, "stopped"),
                                        ("its connection was lost", True, "none")):
                with self.subTest(powershell=powershell, case=case):
                    extra = {"FIXTURE_SETUP_LOST": "1"} if lost else {}
                    output, log = self.failed_install(powershell, secret, FIXTURE_LOCKDOWN_RECEIPT=receipt, **extra)
                    self.assertIn("subspace-setup failed on the VM; read its output above.", output)
                    self.assertEqual("Kept /root/" in output, lost)
                    self.assertIn("database-url-file", log, "the private input was uploaded")
                    self.assertNotIn("lockdown confirm", log)
                    uploads = list((self.vm / "root").iterdir())
                    self.assertEqual(len(uploads), int(lost))
                    for upload in uploads:
                        shutil.rmtree(upload)

    def failed_install(self, powershell, secret, **extra):
        """A failing install with a private input uploaded: (its output, the SSH commands it ran)."""
        command, env = self.archive_command(powershell=powershell)
        log = self.work / "failure.ssh"
        log.unlink(missing_ok=True)
        env.update({"FIXTURE_SETUP_EXIT": "1", "FIXTURE_SSH_LOG": str(log), **extra})
        install = [*command[:-3], "install", "--target", "example", "--database-url-file", str(secret)]
        result = subprocess.run(install, cwd=self.work, env=env, capture_output=True, text=True, timeout=60)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        return result.stdout + result.stderr, log.read_text()

    def test_a_mistyped_option_rejected_by_setup_removes_the_upload(self):
        self.setup.write_text('''#!/bin/sh
[ "$(cat "$SUBSPACE_SETUP_UPLOAD/lockdown-confirmation")" = none ] || exit 83
shift 2
exec python3 -c 'import argparse; parser = argparse.ArgumentParser(); parser.add_argument("--non-interactive", action="store_true"); parser.parse_args()' "$@"
''')
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            with self.subTest(powershell=powershell):
                if powershell:
                    self.powershell_host()
                command, env = self.archive_command(powershell=powershell, publish=True)
                result = subprocess.run([*command, "--mistyped"], cwd=self.work, env=env,
                                        capture_output=True, text=True, timeout=60)
                output = result.stdout + result.stderr
                self.assertNotEqual(result.returncode, 0, output)
                self.assertIn("unrecognized arguments: --mistyped", output)
                self.assertNotIn("Kept /root/", output)
                self.assertEqual(list((self.vm / "root").iterdir()), [])

    def test_an_outcome_setup_did_not_record_keeps_the_upload(self):
        secret = self.work / "database-url"
        secret.write_text("postgresql://fixture:secret@db.example.com/subspace\n")
        secret.chmod(0o600)
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            if powershell:
                self.powershell_host()
            for case, extra, message in (
                    # The setup connection failed while a separate read of the receipt succeeds: setup may still run.
                    ("lost while running", {"FIXTURE_LOCKDOWN_RECEIPT": "running", "FIXTURE_SETUP_LOST": "1"},
                     "Setup recorded no outcome (running)"),
                    ("killed while running", {"FIXTURE_LOCKDOWN_RECEIPT": "running"},
                     "Setup recorded no outcome (running)"),
                    ("apply failed before its ID", {"FIXTURE_LOCKDOWN_RECEIPT": "applying"},
                     "Setup recorded no outcome (applying)"),
                    ("no receipt", {"FIXTURE_LOCKDOWN_RECEIPT": "none", "FIXTURE_NO_RECEIPT": "1"},
                     "The lockdown receipt could not be read"),
                    ("signalled before setup", {"FIXTURE_LOCKDOWN_RECEIPT": "none", "FIXTURE_SETUP_EXIT": "137"},
                     "outcome is unknown")):
                with self.subTest(powershell=powershell, case=case):
                    output, log = self.failed_install(powershell, secret, **extra)
                    self.assertIn(message, output)
                    self.assertIn("Kept /root/subspace-setup-run.", output)
                    self.assertNotIn("lockdown confirm", log)
                    self.assertNotIn("rm -rf", log)
                    uploads = list((self.vm / "root").iterdir())
                    self.assertEqual(len(uploads), 1, "only the VM can settle it")
                    shutil.rmtree(uploads[0])
            for failure in ({}, {"FIXTURE_CONFIRM_EXIT": "1"}, {"FIXTURE_CONFIRM_EXIT": "124"},
                            {"FIXTURE_CONFIRM_EXIT": "255"}, {"FIXTURE_RECEIPT_LOST": "1"}):
                with self.subTest(powershell=powershell, lost=failure):
                    confirmed = self.vm / "lockdown-confirmed"
                    confirmed.unlink(missing_ok=True)
                    output, log = self.failed_install(powershell, secret, FIXTURE_LOCKDOWN_RECEIPT=LOCKDOWN_ID,
                                                      FIXTURE_SETUP_LOST="1", **failure)
                    self.assertEqual(confirmed.exists(), not failure, output)
                    if not failure:
                        self.assertEqual(confirmed.read_text(), LOCKDOWN_ID)
                    self.assertNotIn("/result.tgz", log)
                    self.assertNotIn("rm -rf", log)
                    uploads = list((self.vm / "root").iterdir())
                    self.assertEqual(len(uploads), 1, output)
                    shutil.rmtree(uploads[0])
            with self.subTest(powershell=powershell, case="watchdog stopped the disconnected setup"):
                output, log = self.failed_install(powershell, secret, FIXTURE_LOCKDOWN_RECEIPT=LOCKDOWN_ID,
                                                  FIXTURE_SETUP_LOST="1", FIXTURE_WATCHDOG_STOPPED="1",
                                                  FIXTURE_RECEIPT_TEXT=LOCKDOWN_ID + " 1")
                self.assertIn("setup watchdog stopped", output)
                self.assertIn("lockdown confirm-id", log, "the workstation's clock does not decide")
                self.assertIn("rm -rf", log)
                self.assertEqual(list((self.vm / "root").iterdir()), [])
            with self.subTest(powershell=powershell, case="the receipt changed between the marker and its read"):
                # The writer recorded its ID just before the kill: read after the marker, it is confirmed.
                (self.vm / "lockdown-confirmed").unlink(missing_ok=True)
                output, log = self.failed_install(powershell, secret, FIXTURE_LOCKDOWN_RECEIPT=LOCKDOWN_ID,
                                                  FIXTURE_SETUP_LOST="1", FIXTURE_WATCHDOG_STOPPED="1",
                                                  FIXTURE_RECEIPT_TEXT="applying",
                                                  FIXTURE_RECEIPT_RACE=LOCKDOWN_ID + " 4102444800")
                self.assertIn("setup watchdog stopped", output)
                self.assertNotIn("Setup recorded no outcome", output)
                self.assertEqual((self.vm / "lockdown-confirmed").read_text(), LOCKDOWN_ID)
                self.assertEqual(list((self.vm / "root").iterdir()), [])
            for code, keep in ((1, True), (42, False)):
                with self.subTest(powershell=powershell, confirmation=code):
                    output, log = self.failed_install(powershell, secret, FIXTURE_LOCKDOWN_RECEIPT=LOCKDOWN_ID,
                                                      FIXTURE_CONFIRM_EXIT=str(code))
                    self.assertIn("confirmation outcome is unknown" if keep else "rolled back or was replaced", output)
                    self.assertEqual("rm -rf" not in log, keep)
                    for upload in (self.vm / "root").iterdir():
                        shutil.rmtree(upload)

    def test_dry_run_connection_loss_keeps_the_upload(self):
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            with self.subTest(powershell=powershell):
                if powershell:
                    self.powershell_host()
                command, env = self.archive_command(powershell=powershell)
                env.update(FIXTURE_SETUP_EXIT="137", FIXTURE_LOCKDOWN_RECEIPT="none")
                result = subprocess.run([*command[:-3], "install", "--target", "example", "--dry-run"], cwd=self.work,
                                        env=env, capture_output=True, text=True, timeout=60)
                output = result.stdout + result.stderr
                self.assertNotEqual(result.returncode, 0, output)
                self.assertIn("outcome is unknown", output)
                self.assertIn("Kept /root/", output)
                upload, = (self.vm / "root").iterdir()
                shutil.rmtree(upload)

    def test_bash_fresh_ssh_timeout_ends_a_stalled_local_process(self):
        source = (Path(__file__).resolve().parents[2] / "install.sh").read_text()
        ssh_wrapper = next(line for line in source.splitlines() if line.startswith("ssh() {"))
        wrapper = source[source.index("vm_fresh_bounded() ("):source.index("read_setup_receipt() {")]
        fake = self.tools / "ssh"
        fake.unlink()
        fake.write_text('#!/bin/sh\nprintf "%s\\n" "$$" > "$FIXTURE_PID"\nexec sleep 30\n')
        fake.chmod(0o755)
        body = ssh_wrapper + '\nfresh_ssh_opts() { ssh_args=(subspace-target); }\n' + wrapper.replace("sleep 35", "sleep .2")
        pid = self.work / "ssh.pid"
        with subprocess.Popen(["bash", "-euc", body + "\nvm_fresh_bounded true"],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True,
                              env={**os.environ, "PATH": str(self.tools) + os.pathsep + os.environ["PATH"],
                                   "FIXTURE_PID": str(pid)}) as run:
            try:
                _, stderr = run.communicate(timeout=4)
                self.assertEqual(run.returncode, 124, stderr)
                with self.assertRaises(ProcessLookupError):
                    os.kill(int(pid.read_text()), 0)
            finally:
                # Contain the fixture even if a regression leaves the real SSH process running.
                with suppress(ProcessLookupError):
                    os.killpg(run.pid, signal.SIGKILL)

    @unittest.skipUnless(shutil.which("pwsh"), "requires PowerShell")
    def test_powershell_timeout_reaps_ssh_after_stopping_surviving_children(self):
        source = (Path(__file__).resolve().parents[2] / "install.ps1").read_text()
        wrapper = source[source.index("function Stop-FreshSsh("):source.index("function Get-VmOutput(")]
        mock = r'''
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
$State = $PSScriptRoot
class FixtureProcess {
    [int]$Id = 123
    [datetime]$StartTime = [datetime]"2025-01-02"
    [int]$Handle = 4
    [int]$ExitCode = 0
    [bool]$HasExited = $false
    [string]$Output
    [bool]WaitForExit([int]$Limit) {
        if ($Limit -ge 10000) { return $false }
        if ($this.Output) {
            if (-not [IO.File]::Exists($this.Output)) { throw 'Output was removed before reaping' }
            [IO.File]::AppendAllText($env:TRACE, 'reap;')
        }
        return $true
    }
    [void]Kill() { $this.HasExited = $true; [IO.File]::AppendAllText($env:TRACE, 'kill;') }
    [void]Dispose() { }
}
function Format-Arguments($ArgsToFormat) { return $ArgsToFormat }
function taskkill.exe { }
function Get-CimInstance($ClassName, $Filter, $OperationTimeoutSec) {
    if ($Filter -ne 'ParentProcessId = 123') { throw 'Wrong parent' }
    [IO.File]::AppendAllText($env:TRACE, 'children;')
    [pscustomobject]@{ ProcessId = 321; CreationDate = [datetime]"2025-01-01" }
    [pscustomobject]@{ ProcessId = 456; CreationDate = [datetime]"2025-01-03" }
}
function Start-Process($FilePath, $ArgumentList, [switch]$NoNewWindow, [switch]$PassThru, $RedirectStandardOutput) {
    $process = [FixtureProcess]::new()
    if ($FilePath -eq 'taskkill.exe') { [IO.File]::AppendAllText($env:TRACE, (($ArgumentList -join ' ') + ';')) }
    else { $script:outputFile = $RedirectStandardOutput; $process.Output = $RedirectStandardOutput }
    return $process
}
'''
        script, trace = self.work / "reap.ps1", self.work / "reap.log"
        script.write_text(mock + wrapper + "\n$result = Read-Vm @('true') -Fresh\n"
                          "if ($result.Code -ne 124 -or (Test-Path $outputFile)) { exit 1 }\n")
        result = subprocess.run(["pwsh", "-NoProfile", "-File", script], capture_output=True, timeout=10,
                                env={**os.environ, "TRACE": str(trace)})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(trace.read_text(), "kill;reap;children;/T /F /PID 456;")

    @unittest.skipUnless(shutil.which("pwsh"), "requires PowerShell")
    def test_powershell_result_timeout_terminates_a_stalled_child_after_ssh_exits(self):
        source = (Path(__file__).resolve().parents[2] / "install.ps1").read_text()
        fresh = source[source.index("function Format-Arguments("):source.index("function Read-Vm(")]
        receive = source[source.index("function Receive-SetupResults("):source.index("function Expand-SetupResults(")]
        fake = self.tools / "ssh.exe"
        fake.write_text("""#!/usr/bin/env python3
import os, subprocess
from pathlib import Path
child = subprocess.Popen(['sleep', '48'], stderr=subprocess.DEVNULL)
Path(os.environ['PIDS']).write_text(f'{os.getpid()} {child.pid}')
""")
        fake.chmod(0o755)
        kill = self.tools / "taskkill.exe"
        kill.write_text('''#!/bin/sh
printf '%s\n' "$*" > "$KILL_TRACE"
[ "$1 $2 $3" = '/T /F /PID' ] && kill -KILL "$4"
''')
        kill.chmod(0o755)
        script = self.work / "result-child.ps1"
        script.write_text(r'''
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
$State = $PSScriptRoot
function Die($Message) { [Console]::Error.WriteLine($Message); exit 1 }
function Get-CimInstance($ClassName, $Filter, $OperationTimeoutSec) {
    $parent, $child = [IO.File]::ReadAllText($env:PIDS).Split(' ')
    if ($Filter -ne "ParentProcessId = $parent") { throw 'Wrong parent' }
    if (Get-Process -Id $parent -ErrorAction SilentlyContinue) { throw 'SSH leader still running' }
    return [pscustomobject]@{ ProcessId = [int]$child; CreationDate = [datetime]::Now }
}
''' + fresh + receive + "\nReceive-SetupResults '/root/fixture-upload'\n")
        pids, trace = self.work / "child.pids", self.work / "kill.trace"
        try:
            result = subprocess.run(["pwsh", "-NoProfile", "-File", script], capture_output=True, timeout=41, text=True,
                                    env={**os.environ, "PATH": str(self.tools) + os.pathsep + os.environ["PATH"],
                                         "PIDS": str(pids), "KILL_TRACE": str(trace)})
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
            self.assertIn("did not arrive within 35 seconds", result.stderr)
            _, child = pids.read_text().split()
            self.assertEqual(trace.read_text(), f"/T /F /PID {child}\n")
        finally:
            if pids.exists():
                with suppress(ProcessLookupError):
                    os.kill(int(pids.read_text().split()[1]), signal.SIGKILL)

    def test_a_receipt_lost_with_the_connection_keeps_the_upload(self):
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            with self.subTest(powershell=powershell):
                if powershell:
                    self.powershell_host()
                command, env = self.archive_command(powershell=powershell)
                env["FIXTURE_RECEIPT_LOST"] = "137"
                result = subprocess.run(command, cwd=self.work, env=env, capture_output=True, text=True, timeout=60)
                output = result.stdout + result.stderr
                self.assertNotEqual(result.returncode, 0, output)
                self.assertIn("receipt could not be read; the outcome is unknown", output)
                self.assertIn("Kept /root/subspace-setup-run.", output)
                self.assertEqual(len(list((self.vm / "root").iterdir())), 1, "only the VM can settle it")
                for upload in (self.vm / "root").iterdir():
                    shutil.rmtree(upload)

    def test_destroy_waits_for_a_paused_install_and_a_lock_creates_no_target_folder(self):
        spooling, release = self.work / "a.spooling", self.work / "a.release"
        command, env = self.archive_command()
        install = subprocess.Popen(command, cwd=self.work, env={**env, "FIXTURE_SPOOL_STARTED": str(spooling),
                                                                 "FIXTURE_SPOOL_RELEASE": str(release)},
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        destroy = None
        try:
            deadline = time.monotonic() + 30
            while not spooling.exists():
                self.assertIsNone(install.poll(), "the install ended before it paused")
                self.assertLess(time.monotonic(), deadline)
                time.sleep(.05)
            destroy = subprocess.Popen(["bash", str(self.root / "install.sh"), "destroy", "--target", "example"],
                                       cwd=self.work, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            time.sleep(1.5)
            self.assertIsNone(destroy.poll(), "destroy read the target while an install held it")
            release.touch()
            output = install.communicate(timeout=60)
            self.assertEqual(install.returncode, 0, output)
            output = destroy.communicate(timeout=60)
            self.assertIn("Waiting for another installer run against target 'example' to finish.", output[0])
            self.assertIn("Delete remote VMs with your cloud provider", output[1])
            self.assertTrue((self.home / "targets/example/target.env").exists())
        finally:
            release.touch()
            for run in (install, destroy):
                if run is not None and run.poll() is None:
                    run.kill()
                    run.communicate()
        fresh = subprocess.run(["bash", str(self.root / "install.sh"), "destroy", "--target", "fresh"], cwd=self.work,
                               env=env, capture_output=True, text=True, timeout=30)
        self.assertIn("No target 'fresh'", fresh.stderr)
        self.assertFalse((self.home / "targets/fresh").exists(), "taking a lock creates no target folder")
        self.assertTrue((self.home / "locks/fresh.lock").exists())

    def test_invalid_or_failed_upload_allocation_never_triggers_a_remote_delete(self):
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            if powershell:
                self.powershell_host()
            for reply, code in (("/outside/fixture", 0), ("/root/subspace-setup-run.Abc123XY\n", 0),
                                ("/root/subspace-setup-run.Abc123XY", 1)):
                with self.subTest(powershell=powershell, reply=reply, code=code):
                    log = self.work / "allocation.ssh"
                    log.unlink(missing_ok=True)
                    command, env = self.archive_command(powershell=powershell)
                    env.update(FIXTURE_SSH_LOG=str(log), FIXTURE_UPLOAD_REPLY=reply, FIXTURE_UPLOAD_EXIT=str(code))
                    result = subprocess.run(command, cwd=self.work, env=env, capture_output=True, text=True, timeout=60)
                    self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                    self.assertIn("mktemp", log.read_text())
                    self.assertNotIn("rm -rf", log.read_text())

    def test_a_fleet_install_waits_for_the_shared_irc_servers_setup_run(self):
        target = self.home / "targets/shared-irc"
        target.mkdir()
        origin = self.home / "targets/example"
        for name in ("target.env", "known_hosts"):
            shutil.copyfile(origin / name, target / name)
        self.results_bundle({"summary.env": "SUBSPACE_LOCKDOWN=0\nSUBSPACE_IRC_HOST=irc.example.com\n"
                                          "SUBSPACE_IRC_PORT=6697\nSUBSPACE_IRC_SELF_SIGNED=1\nSUBSPACE_IRC_CERTIFICATE_SEEDS=0\n",
                             "ca.pem": "fixture CA\n", "audit.txt": "PASS fixture\n", "audit.exit": "0\n"})
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            with self.subTest(powershell=powershell):
                if powershell:
                    self.powershell_host()
                for name in ("summary.env", "ca.pem"):
                    (target / name).unlink(missing_ok=True)
                started, release, log = (self.work / name for name in ("irc.spooling", "irc.release", "fleet.ssh"))
                for path in (started, release, log):
                    path.unlink(missing_ok=True)
                cmd, env = self.archive_command(powershell=powershell)
                first = subprocess.Popen([*cmd[:-1], "shared-irc"], cwd=self.work,
                                         env={**env, "FIXTURE_SPOOL_STARTED": str(started),
                                              "FIXTURE_SPOOL_RELEASE": str(release)},
                                         stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                second = None
                try:
                    until = time.monotonic() + 30
                    while not started.exists():
                        self.assertIsNone(first.poll(), first.stderr.read() if first.poll() is not None else "")
                        self.assertLess(time.monotonic(), until)
                        time.sleep(.025)
                    second = subprocess.Popen([*cmd[:-3], "install", "--target", "example", "--irc-server", "shared-irc", "--dry-run"],
                                              cwd=self.work, env={**env, "FIXTURE_SSH_LOG": str(log)}, stdout=subprocess.PIPE,
                                              stderr=subprocess.PIPE, text=True)
                    time.sleep(1.5)
                    self.assertIsNone(second.poll(), "the fleet tried to read the not-yet-published IRC summary")
                    self.assertFalse(log.exists(), "the fleet reached SSH while the IRC target was locked")
                    release.touch()
                    for run in (first, second):
                        output = run.communicate(timeout=60)
                        self.assertEqual(run.returncode, 0, output)
                    self.assertRegex(log.read_text(), r"'?--irc-host'? '?irc\.example\.com'?")
                finally:
                    release.touch()
                    for run in (first, second):
                        if run is not None and run.poll() is None:
                            run.kill()
                            run.communicate()

    def irc_fleet(self):
        """A fleet target, 'fleet', that an earlier run joined to the shared IRC server 'example' (irc-target), and
        the desktop profile its desktop command writes."""
        fleet, origin = self.home / "targets/fleet", self.home / "targets/example"
        fleet.mkdir(exist_ok=True)
        for name in ("target.env", "known_hosts"):
            shutil.copyfile(origin / name, fleet / name)
        (fleet / "summary.env").write_text("SUBSPACE_LOCKDOWN=0\nSUBSPACE_IRC_MODE=remote\nSUBSPACE_IRC_HOST=irc.example.com\n"
                                           "SUBSPACE_IRC_PORT=6697\nSUBSPACE_ADMIN_ACCOUNT=admiral\n"
                                           "SUBSPACE_FLEET_SLUG=fleet\nSUBSPACE_FLEET_NAME=Fleet\nSUBSPACE_CHANNELS=#a #b\n"
                                           "SUBSPACE_STARGATE_API=0\nSUBSPACE_AGENTSVIEW=1\n")
        (fleet / "irc-target").write_text("example\nirc.example.com\n6697\n")
        profile = self.work / "profile"
        shutil.rmtree(profile, ignore_errors=True)
        return fleet, profile

    def irc_results(self):
        self.results_bundle({"summary.env": "SUBSPACE_LOCKDOWN=0\nSUBSPACE_IRC_HOST=irc.example.com\nSUBSPACE_IRC_PORT=6697\n",
                             "ca.pem": "fixture CA\n", "audit.txt": "PASS fixture\n", "audit.exit": "0\n"})

    def desktop(self, powershell, profile, **extra):
        command, env = self.archive_command(powershell=powershell)
        return subprocess.Popen([*command[:-3], "desktop", "--target", "fleet"], cwd=self.work,
                                env={**env, "SUBSPACE_DESKTOP_DIR": str(profile), **extra},
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def test_an_irc_server_rerun_that_fails_after_activation_is_unfinished_never_moved(self):
        irc = self.home / "targets/example"
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            with self.subTest(powershell=powershell):
                if powershell:
                    self.powershell_host()
                fleet, profile = self.irc_fleet()
                self.irc_results()
                command, env = self.archive_command(powershell=powershell)
                self.assertEqual(subprocess.run(command, cwd=self.work, env=env, capture_output=True, timeout=60).returncode, 0)
                self.assertTrue((irc / "summary.env").exists())
                # The rerun activates a new server on the VM, then fails before its lockdown.
                env.update(FIXTURE_LOCKDOWN_RECEIPT="none", FIXTURE_SETUP_EXIT="1")
                result = subprocess.run(command, cwd=self.work, env=env, capture_output=True, text=True, timeout=60)
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertFalse((irc / "summary.env").exists())
                self.assertTrue((irc / "publishing").exists(), "its last setup did not finish")
                desktop = self.desktop(powershell, profile)
                output = desktop.communicate(timeout=60)
                self.assertNotEqual(desktop.returncode, 0, output)
                self.assertIn("did not finish its last setup", "".join(output))
                self.assertTrue((fleet / "irc-target").exists(), "never forgotten as a move")
                cmd, env = self.archive_command(powershell=powershell)
                install = subprocess.run([*cmd[:-3], "install", "--target", "fleet", "--irc-server", "example", "--dry-run"],
                                         cwd=self.work, env=env, capture_output=True, text=True, timeout=60)
                self.assertNotEqual(install.returncode, 0)
                self.assertIn("did not finish its last setup", install.stdout + install.stderr)
                # A successful rerun publishes it again.
                self.irc_results()
                self.assertEqual(subprocess.run(cmd, cwd=self.work, env=env, capture_output=True, timeout=60).returncode, 0)
                self.assertFalse((irc / "publishing").exists())
                desktop = self.desktop(powershell, profile)
                output = desktop.communicate(timeout=60)
                self.assertEqual(desktop.returncode, 0, output)
                network, = json.loads((profile / "irc/config.json").read_text())["networks"]
                self.assertEqual((network["id"], network["host"]), ("example", "irc.example.com"))

    def test_a_destroyed_irc_target_is_a_move(self):
        irc = self.home / "targets/example"
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            with self.subTest(powershell=powershell):
                if powershell:
                    self.powershell_host()
                fleet, profile = self.irc_fleet()
                saved = self.work / "irc-saved"
                shutil.rmtree(saved, ignore_errors=True)
                shutil.move(irc, saved)  # As destroy deletes it.
                try:
                    desktop = self.desktop(powershell, profile)
                    output = desktop.communicate(timeout=60)
                    self.assertEqual(desktop.returncode, 0, output)
                    self.assertIn("does not manage", "".join(output))
                    self.assertFalse((fleet / "irc-target").exists(), "the fleet moved off the destroyed server")
                    self.assertFalse(irc.exists(), "reading the route created no target folder")
                finally:
                    shutil.move(saved, irc)

    def test_desktop_waits_for_a_concurrent_irc_server_run(self):
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            with self.subTest(powershell=powershell):
                if powershell:
                    self.powershell_host()
                fleet, profile = self.irc_fleet()
                self.irc_results()
                previous = self.home / "targets/example/summary.env"
                previous.write_text("SUBSPACE_IRC_HOST=irc.example.com\n")
                started, release = self.work / "irc.spooling", self.work / "irc.release"
                for path in (started, release):
                    path.unlink(missing_ok=True)
                command, env = self.archive_command(powershell=powershell)
                server = subprocess.Popen(command, cwd=self.work, env={**env, "FIXTURE_SPOOL_STARTED": str(started),
                                                                        "FIXTURE_SPOOL_RELEASE": str(release)},
                                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                desktop = None
                try:
                    until = time.monotonic() + 30
                    while not started.exists():
                        self.assertIsNone(server.poll(), "irc-server ended before it paused")
                        self.assertLess(time.monotonic(), until)
                        time.sleep(.025)
                    self.assertFalse((previous.parent / "publishing").exists(), "spooling has not started setup")
                    self.assertEqual(previous.read_text(), "SUBSPACE_IRC_HOST=irc.example.com\n")
                    desktop = self.desktop(powershell, profile)
                    time.sleep(1.5)
                    self.assertIsNone(desktop.poll(), "desktop read the IRC server while its setup held it")
                    self.assertFalse((profile / "irc").exists())
                    release.touch()
                    for run in (server, desktop):
                        output = run.communicate(timeout=60)
                        self.assertEqual(run.returncode, 0, output)
                    network, = json.loads((profile / "irc/config.json").read_text())["networks"]
                    self.assertEqual(network["id"], "example")
                    self.assertEqual((fleet / "irc-target").read_text(), "example\nirc.example.com\n6697\n")
                finally:
                    release.touch()
                    for run in (server, desktop):
                        if run is not None and run.poll() is None:
                            run.kill()
                            run.communicate()

    def test_an_unready_saved_irc_route_is_refused_before_allocating_an_upload(self):
        self.irc_fleet()
        (self.home / "targets/example/publishing").touch()
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            with self.subTest(powershell=powershell):
                if powershell:
                    self.powershell_host()
                command, env = self.archive_command(powershell=powershell)
                log = self.work / "unready-route.ssh"
                log.unlink(missing_ok=True)
                env["FIXTURE_SSH_LOG"] = str(log)
                result = subprocess.run([*command[:-3], "install", "--target", "fleet"], cwd=self.work,
                                        env=env, capture_output=True, text=True, timeout=60)
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn("did not finish its last setup", result.stdout + result.stderr)
                self.assertFalse(log.exists(), "unready route is refused before reaching SSH")

    def test_main_s_name_only_binding_upgrades_only_at_the_fleets_original_endpoint(self):
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            with self.subTest(powershell=powershell):
                if powershell:
                    self.powershell_host()
                fleet, profile = self.irc_fleet()
                binding = fleet / "irc-target"
                binding.write_text("example\n")
                config = profile / "irc/config.json"
                config.parent.mkdir(parents=True)
                config.write_text(json.dumps({"networks": [
                    {"id": "example", "host": "irc.example.com", "port": 6697, "autoConnect": True},
                    {"id": "manual", "host": "manual.example.com", "port": 6697, "autoConnect": True},
                ]}))
                before = config.read_bytes()
                server = self.home / "targets/example/summary.env"
                server.write_text("SUBSPACE_IRC_HOST=moved.example.com\nSUBSPACE_IRC_PORT=6697\n")
                command, env = self.archive_command(powershell=powershell)
                refused = subprocess.run([*command[:-3], "install", "--target", "fleet"], cwd=self.work,
                                         env=env, capture_output=True, text=True, timeout=30)
                output = refused.stdout + refused.stderr
                self.assertNotEqual(refused.returncode, 0, output)
                self.assertIn("legacy IRC server has moved", output)
                self.assertEqual(binding.read_text(), "example\n")
                desktop = self.desktop(powershell, profile)
                output = "".join(desktop.communicate(timeout=30))
                self.assertNotEqual(desktop.returncode, 0, output)
                self.assertIn("run install with --irc-server", output)
                self.assertEqual(binding.read_text(), "example\n")
                self.assertEqual(config.read_bytes(), before)
                config.unlink()
                server.write_text("SUBSPACE_IRC_HOST=IRC.Example.COM\nSUBSPACE_IRC_PORT=06697\n")
                upgraded = self.desktop(powershell, profile)
                output = "".join(upgraded.communicate(timeout=30))
                self.assertEqual(upgraded.returncode, 0, output)
                self.assertEqual(binding.read_text(), "example\nirc.example.com\n6697\n")
                network, = json.loads((profile / "irc/config.json").read_text())["networks"]
                self.assertEqual((network["id"], network["host"], network["port"]), ("example", "irc.example.com", 6697))

    def test_a_legacy_binding_on_a_local_fleet_is_forgotten_by_install_and_desktop(self):
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            if powershell:
                self.powershell_host()
            for action in ("install", "desktop"):
                with self.subTest(powershell=powershell, action=action):
                    fleet, profile = self.irc_fleet()
                    summary = (fleet / "summary.env").read_text().replace("IRC_MODE=remote", "IRC_MODE=local")
                    (fleet / "summary.env").write_text(summary)
                    binding = fleet / "irc-target"
                    binding.write_text("example\n")
                    (self.home / "targets/example/publishing").touch()  # An unused server need not be ready.
                    self.results_bundle({"summary.env": summary, "irc.password": "fixture password\n",
                                         "audit.txt": "PASS fixture\n", "audit.exit": "0\n"})
                    command, env = self.archive_command(powershell=powershell)
                    result = subprocess.run([*command[:-3], action, "--target", "fleet"], cwd=self.work,
                                            env={**env, "SUBSPACE_DESKTOP_DIR": str(profile)},
                                            capture_output=True, text=True, timeout=60)
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                    self.assertFalse(binding.exists())
                    network, = json.loads((profile / "irc/config.json").read_text())["networks"]
                    self.assertEqual((network["id"], network["host"]), ("fleet", "127.0.0.1"))

    def test_the_closing_steps_follow_the_fleets_sign_in(self):
        # A fleet set up for workstation pairing is reached by pairing Subspace Desktop, never development sign-in.
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            if powershell:
                self.powershell_host()
            for sign_in, step, other in (("", "3. Run the desktop", "Pair the desktop"),
                                         ("pairing", "3. Pair the desktop", "as the admin")):
                with self.subTest(powershell=powershell, sign_in=sign_in):
                    fleet, profile = self.irc_fleet()
                    (fleet / "irc-target").unlink()
                    summary = ((fleet / "summary.env").read_text().replace("IRC_MODE=remote", "IRC_MODE=local")
                               + f"SUBSPACE_SIGN_IN={sign_in}\n")
                    self.results_bundle({"summary.env": summary, "irc.password": "fixture password\n",
                                         "audit.txt": "PASS fixture\n", "audit.exit": "0\n"})
                    command, env = self.archive_command(powershell=powershell)
                    result = subprocess.run([*command[:-3], "install", "--target", "fleet"], cwd=self.work,
                                            env={**env, "SUBSPACE_DESKTOP_DIR": str(profile)},
                                            capture_output=True, text=True, timeout=60)
                    output = result.stdout + result.stderr
                    self.assertEqual(result.returncode, 0, output)
                    self.assertIn(step, output)
                    self.assertNotIn(other, output)

    def test_desktops_irc_connection_matches_the_fleets_record(self):
        # Channels needs the desktop's IRC network to match the fleet's record exactly: loopback for a fleet on the
        # VM, as before, and the private name with TLS for one set up for workstation pairing.
        paired = ("SUBSPACE_SIGN_IN=pairing\nSUBSPACE_IRC_ADVERTISE_HOST=fleet.example.com\n"
                  "SUBSPACE_IRC_ADVERTISE_PORT=6697\n")
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            if powershell:
                self.powershell_host()
            for added, (host, port, tls) in (("", ("127.0.0.1", 6667, False)),
                                             (paired, ("fleet.example.com", 6697, True))):
                with self.subTest(powershell=powershell, paired=bool(added)):
                    fleet, profile = self.irc_fleet()
                    (fleet / "irc-target").unlink()
                    summary = (fleet / "summary.env").read_text().replace("IRC_MODE=remote", "IRC_MODE=local") + added
                    self.results_bundle({"summary.env": summary, "irc.password": "fixture password\n",
                                         "audit.txt": "PASS fixture\n", "audit.exit": "0\n"})
                    command, env = self.archive_command(powershell=powershell)
                    result = subprocess.run([*command[:-3], "install", "--target", "fleet"], cwd=self.work,
                                            env={**env, "SUBSPACE_DESKTOP_DIR": str(profile)},
                                            capture_output=True, text=True, timeout=60)
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                    network, = json.loads((profile / "irc/config.json").read_text())["networks"]
                    password = network["sasl"].pop("passwordFile")
                    self.assertTrue(password.endswith("irc.password"), password)
                    self.assertEqual(network, {"id": "fleet", "name": "Fleet (fleet VM)", "host": host, "port": port,
                                               "tls": tls, "nickname": "admiral", "sasl": {"username": "admiral"},
                                               "channels": ["#a", "#b"], "autoConnect": True})

    def test_a_redirected_output_makes_setup_non_interactive(self):
        # With a terminal for input but output going to a file or a pipe, setup runs non-interactively, so the
        # owner's invite never reaches the log: as with --yes.
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            if powershell:
                self.powershell_host()
            for terminal_output in (True, False):
                with self.subTest(powershell=powershell, terminal_output=terminal_output):
                    fleet, profile = self.irc_fleet()
                    (fleet / "irc-target").unlink()
                    summary = (fleet / "summary.env").read_text().replace("IRC_MODE=remote", "IRC_MODE=local")
                    self.results_bundle({"summary.env": summary, "irc.password": "fixture password\n",
                                         "audit.txt": "PASS fixture\n", "audit.exit": "0\n"})
                    command, env = self.archive_command(powershell=powershell)
                    record = self.work / "setup.args"
                    record.unlink(missing_ok=True)
                    terminals = [pty.openpty() for _ in range(2 if terminal_output else 1)]
                    output = []

                    def drain(fd):
                        with suppress(OSError):
                            while chunk := os.read(fd, 4096):
                                output.append(chunk)
                    readers = [threading.Thread(target=drain, args=(master,), daemon=True) for master, _ in terminals]
                    for reader in readers:
                        reader.start()
                    out = terminals[1][1] if terminal_output else subprocess.PIPE
                    run = subprocess.Popen([*command[:-3], "install", "--target", "fleet"], cwd=self.work,
                                           env={**env, "SUBSPACE_DESKTOP_DIR": str(profile),
                                                "FIXTURE_SETUP_ARGS": str(record)},
                                           stdin=terminals[0][1], stdout=out, stderr=subprocess.STDOUT)
                    for _, slave in terminals:
                        os.close(slave)
                    piped = run.communicate(timeout=60)[0] or b""
                    for master, _ in terminals:
                        os.close(master)
                    text = (piped + b"".join(output)).decode(errors="replace")
                    self.assertEqual(run.returncode, 0, text)
                    self.assertEqual("--non-interactive" in record.read_text().split(), not terminal_output, text)

    def test_bash_does_not_ignore_extra_or_unterminated_binding_lines(self):
        fleet, profile = self.irc_fleet()
        for text in ("example\nirc.example.com\n6697", "example\nirc.example.com\n6697\nextra", "example\nirc.example.com\n6697\n\n"):
            with self.subTest(text=text):
                (fleet / "irc-target").write_text(text)
                run = self.desktop(False, profile)
                output = "".join(run.communicate(timeout=30))
                self.assertNotEqual(run.returncode, 0, output)
                self.assertIn("Invalid saved IRC binding", output)

    def test_moves_do_not_require_the_old_saved_irc_server_to_be_ready(self):
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            with self.subTest(powershell=powershell):
                if powershell:
                    self.powershell_host()
                fleet, profile = self.irc_fleet()
                (self.home / "targets/example/publishing").touch()
                self.results_bundle({"summary.env": (fleet / "summary.env").read_text().replace(
                    "IRC_MODE=remote", "IRC_MODE=local").replace("irc.example.com", "127.0.0.1"),
                    "irc.password": "fixture password\n", "audit.txt": "PASS fixture\n", "audit.exit": "0\n"})
                command, env = self.archive_command(powershell=powershell)
                env["SUBSPACE_DESKTOP_DIR"] = str(profile)
                command = [*command[:-3], "install", "--target", "fleet"]
                env["FIXTURE_SETUP_ARGS"] = str(self.work / "move.args")
                for flags in (["--dry-run", "--irc-host", "other.example.com", "--irc-port", "06698"], ["--irc=local"]):
                    result = subprocess.run([*command, *flags], cwd=self.work, env=env,
                                            capture_output=True, text=True, timeout=60)
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                    self.assertEqual((fleet / "irc-target").exists(), "--dry-run" in flags)
                    # The real VM parser takes what the host passed on, in the one option grammar.
                    verb, *args = (self.work / "move.args").read_text().split()
                    self.assertEqual(verb, "setup")
                    parsed = fleet_setup.parse_args(args)
                    if "--dry-run" in flags:
                        self.assertEqual((parsed.irc_host, parsed.irc_port), ("other.example.com", 6698))
                    else:
                        self.assertEqual(parsed.irc, "local")

    def test_move_retry_uses_the_old_binding_not_the_already_published_summary(self):
        self.assert_move_retry(legacy=False)

    def test_move_retry_does_not_reinterpret_mains_name_only_binding(self):
        self.assert_move_retry(legacy=True)

    def assert_move_retry(self, *, legacy):
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            with self.subTest(powershell=powershell):
                if powershell:
                    self.powershell_host()
                fleet, profile = self.irc_fleet()
                binding = (fleet / "irc-target").read_text()
                if legacy:
                    (fleet / "irc-target").write_text("example\n")
                (self.home / "targets/example/publishing").touch()
                summary = (fleet / "summary.env").read_text().replace("irc.example.com", "new.example.com").replace(
                    "SUBSPACE_STARGATE_API=0", "SUBSPACE_STARGATE_API=1\nSUBSPACE_STARGATE_API_PORT=8484")
                results = {"summary.env": summary, "audit.txt": "PASS fixture\n", "audit.exit": "0\n"}
                self.results_bundle(results)
                command, env = self.archive_command(powershell=powershell)
                env["SUBSPACE_DESKTOP_DIR"] = str(profile)
                command = [*command[:-3], "install", "--target", "fleet", "--irc-host", "new.example.com"]
                result = subprocess.run(command, cwd=self.work, env=env, capture_output=True, text=True, timeout=60)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("stargate-api.token", result.stdout + result.stderr)
                self.assertEqual((fleet / "summary.env").read_text(), summary)
                self.assertEqual((fleet / "irc-target").read_text(), binding)
                self.results_bundle({**results, "stargate-api.token": "fixture\n"})
                result = subprocess.run(command, cwd=self.work, env=env, capture_output=True, text=True, timeout=60)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertFalse((fleet / "irc-target").exists())

    def test_an_equivalent_irc_endpoint_spelling_keeps_the_saved_route(self):
        # Setup reads --irc-port as an integer and the host name in any case: 06697 and IRC.Example.com name the saved
        # server, which is not ready, so the install stops on it; another port is a move; a spelling setup would
        # refuse is refused before any SSH.
        self.irc_fleet()
        (self.home / "targets/example/publishing").touch()
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            if powershell:
                self.powershell_host()
            command, env = self.archive_command(powershell=powershell)
            command = [*command[:-3], "install", "--target", "fleet", "--dry-run"]
            for flags, message in ((["--irc-port", "06697"], "did not finish its last setup"),
                                   (["--irc-host", "IRC.Example.com", "--irc-port=6697"], "did not finish its last setup"),
                                   (["--irc-port", "6x97"], "Invalid --irc-host or --irc-port."),
                                   (["--irc-port", "6698"], None)):
                with self.subTest(powershell=powershell, flags=flags):
                    result = subprocess.run([*command, *flags], cwd=self.work, env=env, capture_output=True, text=True,
                                            timeout=60)
                    output = result.stdout + result.stderr
                    if message is None:
                        self.assertEqual(result.returncode, 0, output)
                    else:
                        self.assertNotEqual(result.returncode, 0, output)
                        self.assertIn(message, output)
                    for upload in (self.vm / "root").glob("*"):
                        shutil.rmtree(upload)

    def test_given_irc_server_publishes_the_new_binding_as_one_record(self):
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            with self.subTest(powershell=powershell):
                if powershell:
                    self.powershell_host()
                fleet, profile = self.irc_fleet()
                other = self.home / "targets/other"
                shutil.copytree(self.home / "targets/example", other, dirs_exist_ok=True)
                (other / "summary.env").write_text("SUBSPACE_IRC_HOST=new.example.com\nSUBSPACE_IRC_PORT=6698\n")
                summary = (fleet / "summary.env").read_text().replace("irc.example.com", "new.example.com").replace("6697", "6698")
                self.results_bundle({"summary.env": summary, "audit.txt": "PASS fixture\n", "audit.exit": "0\n",
                                     "irc-bundle.json": '{"fleet":"fleet"}\n'})
                command, env = self.archive_command(powershell=powershell)
                env["SUBSPACE_DESKTOP_DIR"] = str(profile)
                command = [*command[:-3], "install", "--target", "fleet", "--irc-server", "other"]
                result = subprocess.run(command, cwd=self.work, env=env, capture_output=True, text=True, timeout=60)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertEqual((fleet / "irc-target").read_text(), "other\nnew.example.com\n6698\n")
                network, = json.loads((profile / "irc/config.json").read_text())["networks"]
                self.assertEqual((network["id"], network["host"], network["port"]), ("other", "new.example.com", 6698))

    def test_a_mismatched_summary_stops_before_the_shared_irc_server(self):
        # Setup published another endpoint than the given server's: the install stops right after publishing the
        # summary, before irc-server add, the bundle or the API registration, and keeps the old binding.
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            with self.subTest(powershell=powershell):
                if powershell:
                    self.powershell_host()
                fleet, profile = self.irc_fleet()
                binding = (fleet / "irc-target").read_text()
                other = self.home / "targets/other"
                shutil.copytree(self.home / "targets/example", other, dirs_exist_ok=True)
                (other / "summary.env").write_text("SUBSPACE_IRC_HOST=new.example.com\nSUBSPACE_IRC_PORT=6698\n")
                summary = (fleet / "summary.env").read_text().replace("irc.example.com", "new.example.com")
                self.results_bundle({"summary.env": summary.replace("6697", "6699"), "audit.txt": "PASS fixture\n",
                                     "audit.exit": "0\n", "irc-bundle.json": '{"fleet":"fleet"}\n'})
                command, env = self.archive_command(powershell=powershell)
                env["SUBSPACE_DESKTOP_DIR"] = str(profile)
                log = self.work / "mismatched-summary.ssh"
                log.unlink(missing_ok=True)
                env["FIXTURE_SSH_LOG"] = str(log)
                command = [*command[:-3], "install", "--target", "fleet", "--irc-server", "other"]
                result = subprocess.run(command, cwd=self.work, env=env, capture_output=True, text=True, timeout=60)
                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn("different IRC endpoint from the given server", result.stdout + result.stderr)
                self.assertNotIn("irc-server add", log.read_text())
                self.assertEqual((fleet / "irc-target").read_text(), binding)

    def test_invalid_result_members_are_rejected_before_forwarding_the_irc_bundle(self):
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            if powershell:
                self.powershell_host()
            for kind in ("link", "duplicate", "unexpected", "oversized"):
                with self.subTest(powershell=powershell, kind=kind):
                    fleet, _ = self.irc_fleet()
                    server = self.home / "targets/example/summary.env"
                    server.write_text("SUBSPACE_IRC_HOST=irc.example.com\nSUBSPACE_IRC_PORT=6697\n")
                    summary = (fleet / "summary.env").read_bytes()
                    with tarfile.open(self.results, "w:gz") as result:
                        member = tarfile.TarInfo("summary.env")
                        member.size = len(summary)
                        result.addfile(member, io.BytesIO(summary))
                        entry = tarfile.TarInfo("irc-bundle.json")
                        if kind == "link":
                            entry.type, entry.linkname = tarfile.SYMTYPE, "summary.env"
                            result.addfile(entry)
                        elif kind == "duplicate":
                            result.addfile(entry)
                            result.addfile(entry)
                        elif kind == "unexpected":
                            result.addfile(tarfile.TarInfo("other.txt"))
                        else:
                            entry.size = 4 * 1024 * 1024 + 1
                            result.addfile(entry, io.BytesIO(bytes(entry.size)))
                    command, env = self.archive_command(powershell=powershell)
                    log = self.work / "invalid-results.ssh"
                    log.unlink(missing_ok=True)
                    env["FIXTURE_SSH_LOG"] = str(log)
                    command = [*command[:-3], "install", "--target", "fleet", "--irc-server", "example"]
                    run = subprocess.run(command, cwd=self.work, env=env, capture_output=True, text=True, timeout=60)
                    output = run.stdout + run.stderr
                    self.assertNotEqual(run.returncode, 0, output)
                    self.assertIn("Invalid setup results archive", output)
                    calls = log.read_text()
                    self.assertIn("/result.tgz", calls)
                    self.assertNotIn("irc-server add", calls)
                    self.assertNotIn("irc-server secret", calls)
                    self.assertNotIn("irc-server hq", calls)
                    self.assertEqual((fleet / "summary.env").read_bytes(), summary)

    def test_setup_result_stream_is_bounded_on_both_hosts(self):
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            if powershell:
                self.powershell_host()
            for kind in ("oversized", "stall"):
                with self.subTest(powershell=powershell, kind=kind):
                    cmd, env = self.archive_command(powershell=powershell)
                    log, pid = self.work / "stream.ssh", self.work / "stream.pid"
                    log.unlink(missing_ok=True)
                    pid.unlink(missing_ok=True)
                    env.update(FIXTURE_SSH_LOG=str(log), FIXTURE_RESULT_STREAM=kind, FIXTURE_RESULT_PID=str(pid))
                    start = time.monotonic()
                    run = subprocess.run(cmd, cwd=self.work, env=env, capture_output=True, text=True, timeout=46)
                    output = run.stdout + run.stderr
                    self.assertNotEqual(run.returncode, 0, output)
                    self.assertIn("32 MiB" if kind == "oversized" else "35 second", output)
                    self.assertIn("Kept /root/subspace-setup-run.", output)
                    self.assertLess(time.monotonic() - start, 46)
                    self.assertIn("/result.tgz", log.read_text())
                    self.assertNotIn("rm -rf", log.read_text())
                    with self.assertRaises(ProcessLookupError):
                        os.kill(int(pid.read_text()), 0)
                    # The target lock is available again, and the next run can retrieve a normal result.
                    env.pop("FIXTURE_RESULT_STREAM")
                    run = subprocess.run(cmd, cwd=self.work, env=env, capture_output=True, text=True, timeout=20)
                    self.assertEqual(run.returncode, 0, run.stdout + run.stderr)

    def test_noncanonical_dry_run_is_refused_before_any_ssh(self):
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            if powershell:
                self.powershell_host()
            command, env = self.archive_command(powershell=powershell)
            log = self.work / 'refused-dry-run.ssh'
            env['FIXTURE_SSH_LOG'] = str(log)
            for flag in ('--dry-ru', '--dry-run=true', '--DRY-RUN'):
                with self.subTest(powershell=powershell, flag=flag):
                    result = subprocess.run([*command[:-3], 'install', '--target', 'example', flag], cwd=self.work,
                                            env=env, capture_output=True, text=True, timeout=60)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('Spell --dry-run', result.stdout + result.stderr)
                    self.assertFalse(log.exists())

    def test_without_limactl_on_path_the_wrapper_is_not_taken_for_lima(self):
        # The ssh() and limactl() wrappers shadow the commands; the dependency probe looks for the executable.
        tools = self.work / "no-lima"
        tools.mkdir()
        for name in ("bash", "sh", "uname", "dirname", "mkdir", "chmod", "cat", "sort", "mktemp", "rm", "printf", "flock",
                     "perl", "sed", "grep", "head", "tr", "id", "ls", "env"):
            if found := shutil.which(name):
                (tools / name).symlink_to(found)
        _, env = self.archive_command()
        env["PATH"] = str(tools)
        result = subprocess.run([str(tools / "bash"), str(self.root / "install.sh"), "--local", "--target", "lima-less"],
                                cwd=self.work, env=env, capture_output=True, text=True, timeout=30, stdin=subprocess.DEVNULL)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Install Lima", result.stderr, result.stdout + result.stderr)
        self.assertNotIn("limactl: command not found", result.stderr)

    def local_demo_command(self):
        host_home, profile = self.work / "host-home", self.work / "profile"
        state = self.home / "targets/demo"
        state.mkdir()
        (state / "irc-target").write_text("example\nirc.example.com\n6697\n")
        (self.home / "targets/example/publishing").touch()
        (host_home / ".lima/demo").mkdir(parents=True)
        (host_home / ".lima/demo/ssh.config").write_text("")
        for name, body in (("limactl", "[ \"$1\" = list ] && echo Running"), ("sw_vers", "echo 14.0"),
                           ("uname", "if [ \"$1\" = -m ]; then echo arm64; else echo Darwin; fi"), ("curl", "exit 0")):
            (self.tools / name).write_text(f"#!/bin/sh\n{body}\nexit 0\n")
            (self.tools / name).chmod(0o755)
        _, env = self.archive_command()
        env.update(HOME=str(host_home), SUBSPACE_DESKTOP_DIR=str(profile), FIXTURE_SETUP_ARGS=str(self.work / "args"))
        return ["bash", str(self.root / "install.sh"), "--local-demo", "--target", "demo"], env, state, profile

    def test_demo_port_reservation_is_removed_only_when_the_network_cannot_have_used_it(self):
        command, env, state, _ = self.local_demo_command()
        port = state / "local-demo-port"
        for flags, kept in (({"FIXTURE_SPOOL_FAIL": "1"}, False),
                            ({"FIXTURE_SETUP_EXIT": "1", "FIXTURE_LOCKDOWN_RECEIPT": "none"}, False),
                            ({"FIXTURE_SETUP_EXIT": "1", "FIXTURE_LOCKDOWN_RECEIPT": "none",
                              "FIXTURE_DEMO_NETWORK_STARTED": "1"}, True)):
            with self.subTest(flags=flags):
                run = subprocess.run(command, cwd=self.work, env={**env, **flags}, capture_output=True,
                                     text=True, timeout=30)
                self.assertNotEqual(run.returncode, 0, run.stdout + run.stderr)
                self.assertEqual(port.exists(), kept, run.stdout + run.stderr)
        old = port.read_text()
        run = subprocess.run(command, cwd=self.work, env={**env, "FIXTURE_SPOOL_FAIL": "1"},
                             capture_output=True, text=True, timeout=30)
        self.assertNotEqual(run.returncode, 0)
        self.assertEqual(port.read_text(), old)

    def test_unresponsive_demo_receipt_keeps_the_port_and_upload_without_more_ssh(self):
        command, env, state, _ = self.local_demo_command()
        log = self.work / "demo-timeout.ssh"
        env.update(FIXTURE_SSH_LOG=str(log), FIXTURE_SETUP_EXIT="1", FIXTURE_LOCKDOWN_RECEIPT="none",
                   FIXTURE_DEMO_RECEIPT_STALL="1")
        run = subprocess.run(command, cwd=self.work, env=env, capture_output=True, text=True, timeout=45)
        output = run.stdout + run.stderr
        self.assertNotEqual(run.returncode, 0, output)
        self.assertIn("receipt could not be read", output)
        self.assertIn("Kept /root/subspace-setup-run.", output)
        self.assertTrue((state / "local-demo-port").is_file())
        self.assertEqual(len(list((self.vm / "root").glob("subspace-setup-run.*"))), 1)
        calls = log.read_text()
        self.assertIn("/demo-network-started", calls)
        self.assertNotIn("sudo -n test ! -e", calls)
        self.assertNotIn("rm -rf", calls)

    def test_a_preexisting_nonregular_demo_port_is_never_removed(self):
        command, env, state, _ = self.local_demo_command()
        port = state / "local-demo-port"
        for kind in ("symlink", "fifo"):
            with self.subTest(kind=kind):
                if kind == "symlink":
                    port.symlink_to("missing-port")
                else:
                    os.mkfifo(port)
                before = port.lstat()
                run = subprocess.run(command, cwd=self.work, env=env, capture_output=True, text=True, timeout=20)
                self.assertNotEqual(run.returncode, 0, run.stdout + run.stderr)
                self.assertIn("Could not choose a port", run.stderr)
                self.assertEqual((port.lstat().st_ino, port.lstat().st_mode), (before.st_ino, before.st_mode))
                port.unlink()

    def test_local_demo_runs_the_host_path_and_finishes_from_this_runs_summary(self):
        # The network options go to setup; the desktop profile comes from this run's results.
        command, env, state, profile = self.local_demo_command()
        demo = {"address": "100.64.0.1", "controlCA": "fixture control CA\n", "fleetCA": "fixture fleet CA\n",
                "desktop-key": "fixture key\n", "owner-invite": "fixture invite\n"}
        with tarfile.open(self.results, "w:gz") as result:
            for name, text in (("summary.env", "SUBSPACE_LOCKDOWN=0\nSUBSPACE_FLEET_UNIVERSE=movies\n"),
                               ("audit.txt", "fixture audit\n"), ("audit.exit", "0\n"),
                               ("local-demo.json", json.dumps(demo))):
                entry = tarfile.TarInfo(name)
                entry.size = len(text.encode())
                result.addfile(entry, io.BytesIO(text.encode()))
        run = subprocess.run(command,
                             cwd=self.work, env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        args = (self.work / "args").read_text().split()
        self.assertEqual(args[args.index("--demo-network-port"):][:4],
                         ["--demo-network-port", (state / "local-demo-port").read_text().strip(), "--demo-desktop-key",
                          "--demo-owner-invite"])
        self.assertEqual((profile / "fleet-universe").read_text(), "movies\n")
        self.assertEqual((profile / "owner-invite").read_text(), "fixture invite\n")
        self.assertEqual(json.loads((profile / "embedded-network.json").read_text())["api_address"], "100.64.0.1")
        self.assertIn("SUBSPACE_FLEET_UNIVERSE=movies\n", (state / "summary.env").read_text())
        self.assertFalse((state / "irc-target").exists(), "the local demo no longer uses the saved remote IRC server")
        self.assertEqual(list((self.vm / "root").iterdir()), [], "the run's upload is removed")

    @receiver_tools
    def test_bash_does_not_accept_a_noop_receiver(self):
        self.assert_noop_receiver_refused(self.archive)

    def assert_noop_receiver_refused(self, archive):
        receiver = self.setup.with_name("receive-payload.sh")
        original = receiver.read_bytes()
        try:
            receiver.write_bytes(b"#!/bin/bash\nexit 0\n" + original)
            self.assertIn("The lockdown receipt could not be read", archive(publish=True, fails=True))
        finally:
            receiver.write_bytes(original)

if __name__ == "__main__":
    unittest.main()
