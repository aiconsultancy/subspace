"""Host integration: target locking, SSH argument handling and setup completion."""

import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import time
import unittest

from payload_fixtures import BSDTAR, LOCKDOWN_ID, PayloadFixture, receiver_tools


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
                    self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                    self.assertEqual(confirmation.read_text(), LOCKDOWN_ID, result.stdout + result.stderr)
                    commands = log.read_text()
                    self.assertLess(commands.index(f"lockdown confirm {LOCKDOWN_ID}"), commands.index("/result.tgz"))
                    self.assertLess(commands.index(f"lockdown confirm {LOCKDOWN_ID}"), commands.index("rm -rf"))
                    if broken == "summary":
                        summary.rmdir()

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
                for forbidden in ("/result.tgz", "rm -rf", "lockdown confirm "):
                    self.assertNotIn(forbidden, log.read_text())
                self.assertFalse((self.home / "targets/example/summary.env").exists())

    def test_a_failure_before_the_lockdown_reports_it_and_removes_the_upload(self):
        secret = self.work / "database-url"
        secret.write_text("postgresql://fixture:secret@db.example.com/subspace\n")
        secret.chmod(0o600)
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            if powershell:
                self.powershell_host()
            for case, extra in (("setup failed before its lockdown", {"FIXTURE_LOCKDOWN_RECEIPT": "none"}),
                                ("no receipt at all", {"FIXTURE_LOCKDOWN_RECEIPT": "none", "FIXTURE_NO_RECEIPT": "1"})):
                with self.subTest(powershell=powershell, case=case):
                    command, env = self.archive_command(powershell=powershell)
                    log = self.work / "failure.ssh"
                    log.unlink(missing_ok=True)
                    env.update(FIXTURE_SETUP_EXIT="1", FIXTURE_SSH_LOG=str(log), **extra)
                    install = [*command[:-3], "install", "--target", "example", "--database-url-file", str(secret)]
                    result = subprocess.run(install, cwd=self.work, env=env, capture_output=True, text=True, timeout=60)
                    output = result.stdout + result.stderr
                    self.assertNotEqual(result.returncode, 0, output)
                    self.assertIn("subspace-setup failed on the VM; read its output above.", output)
                    self.assertNotIn("Kept /root/", output)
                    self.assertIn("database-url-file", log.read_text(), "the private input was uploaded")
                    self.assertNotIn("lockdown confirm", log.read_text())
                    self.assertEqual(list((self.vm / "root").iterdir()), [], "the upload is removed")

    def test_a_receipt_lost_with_the_connection_keeps_the_upload(self):
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            with self.subTest(powershell=powershell):
                if powershell:
                    self.powershell_host()
                command, env = self.archive_command(powershell=powershell)
                env["FIXTURE_RECEIPT_LOST"] = "1"
                result = subprocess.run(command, cwd=self.work, env=env, capture_output=True, text=True, timeout=60)
                output = result.stdout + result.stderr
                self.assertNotEqual(result.returncode, 0, output)
                self.assertIn("the connection failed", output)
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

    def test_local_demo_runs_the_host_path_and_finishes_from_this_runs_summary(self):
        # install.sh --local-demo against the fake VM, on a fake Mac with a running Lima VM: setup gets the demo's
        # network options as flags, and the desktop profile, its universe included, comes from this run's results.
        host_home, profile = self.work / "host-home", self.work / "profile"
        (host_home / ".lima/demo").mkdir(parents=True)
        (host_home / ".lima/demo/ssh.config").write_text("")
        for name, body in (("limactl", "[ \"$1\" = list ] && echo Running"), ("sw_vers", "echo 14.0"),
                           ("uname", "if [ \"$1\" = -m ]; then echo arm64; else echo Darwin; fi"), ("curl", "exit 0")):
            (self.tools / name).write_text(f"#!/bin/sh\n{body}\nexit 0\n")
            (self.tools / name).chmod(0o755)
        demo = {"address": "100.64.0.1", "controlCA": "fixture control CA\n", "fleetCA": "fixture fleet CA\n",
                "desktop-key": "fixture key\n", "owner-invite": "fixture invite\n"}
        with tarfile.open(self.results, "w:gz") as result:
            for name, text in (("summary.env", "SUBSPACE_LOCKDOWN=0\nSUBSPACE_FLEET_UNIVERSE=movies\n"),
                               ("audit.txt", "fixture audit\n"), ("audit.exit", "0\n"),
                               ("local-demo.json", json.dumps(demo))):
                entry = tarfile.TarInfo(name)
                entry.size = len(text.encode())
                result.addfile(entry, io.BytesIO(text.encode()))
        _, env = self.archive_command()
        env.update(HOME=str(host_home), SUBSPACE_DESKTOP_DIR=str(profile), FIXTURE_SETUP_ARGS=str(self.work / "args"))
        run = subprocess.run(["bash", str(self.root / "install.sh"), "--local-demo", "--target", "demo"],
                             cwd=self.work, env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        state = self.home / "targets/demo"
        args = (self.work / "args").read_text().split()
        self.assertEqual(args[args.index("--demo-network-port"):][:4],
                         ["--demo-network-port", (state / "local-demo-port").read_text().strip(), "--demo-desktop-key",
                          "--demo-owner-invite"])
        self.assertEqual((profile / "fleet-universe").read_text(), "movies\n")
        self.assertEqual((profile / "owner-invite").read_text(), "fixture invite\n")
        self.assertEqual(json.loads((profile / "embedded-network.json").read_text())["api_address"], "100.64.0.1")
        self.assertIn("SUBSPACE_FLEET_UNIVERSE=movies\n", (state / "summary.env").read_text())
        self.assertEqual(list((self.vm / "root").iterdir()), [], "the run's upload is removed")

    @receiver_tools
    def test_bash_does_not_accept_a_noop_receiver(self):
        self.assert_noop_receiver_refused(self.archive)

    def assert_noop_receiver_refused(self, archive):
        receiver = self.setup.with_name("receive-payload.sh")
        original = receiver.read_bytes()
        try:
            receiver.write_bytes(b"#!/bin/bash\nexit 0\n" + original)
            self.assertIn("Setup finished without recording its lockdown.", archive(publish=True, fails=True))
        finally:
            receiver.write_bytes(original)

if __name__ == "__main__":
    unittest.main()
