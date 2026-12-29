"""install.sh upgrade --restore FILE: the refusals, the restore file, the run without a repository refresh, the
Engineer's access list and the registration that may fail. The runs go through install_trace's sandbox."""

import argparse
from contextlib import redirect_stdout
import errno
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import StringIO
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import engineer_admission as admission  # noqa: E402
from fixture import passwd  # noqa: E402
import install_restore  # noqa: E402
import install_trace  # noqa: E402
import installer_io  # noqa: E402
import people  # noqa: E402
import runtime  # noqa: E402
from runtime import Invalid  # noqa: E402
import stargate_source  # noqa: E402

TREE = Path(__file__).resolve().parents[1]
REPOSITORY = "https://example.com/fleet/stargate.git"
COMMIT = "0123456789abcdef0123456789abcdef01234567"
MANIFEST = install_restore.running_manifest()


def record(**changes):
    generation = stargate_source.checkout_path(Path("/"), REPOSITORY, COMMIT).name + "-1a2b3c"
    build = {"repository": REPOSITORY, "commit": COMMIT, "directory": generation, "receipt": "e" * 64}
    value = {"version": 1, "manifest": MANIFEST, "stargate": build}
    for key, change in changes.items():
        target = build if key in build else value
        if change is None:
            target.pop(key)
        else:
            target[key] = change
    return value


def text(value):
    return json.dumps(value).encode()


class RestoreFile(unittest.TestCase):
    """install_restore.check, with this account standing in for root and a private directory for /."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.root.chmod(0o700)
        for name, value in (("ROOT_UID", os.getuid()), ("ROOT_DIRECTORY", self.root)):
            patcher = patch.object(installer_io, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        (self.root / "run").mkdir(mode=0o700)
        self.path = self.root / "run/restore.json"

    def write(self, data, mode=0o600):
        self.path.write_bytes(data)
        self.path.chmod(mode)

    def refused(self, why):
        with self.assertRaises(install_restore.Refused) as caught:
            install_restore.check(self.path, MANIFEST)
        self.assertEqual(str(caught.exception), why)

    def test_a_complete_file_for_this_installer_is_accepted_and_every_field_is_checked(self):
        self.write(text(record()))
        checked = install_restore.check(self.path, MANIFEST)
        self.assertEqual(checked["stargate"]["commit"], COMMIT)
        self.assertEqual(checked["manifest"], MANIFEST)

    def test_a_missing_file_or_directory(self):
        self.refused(install_restore.MISSING)
        self.path = self.root / "absent/restore.json"
        self.refused(install_restore.MISSING)

    def test_an_untrusted_file(self):
        self.write(text(record()), mode=0o620)
        self.refused(install_restore.UNTRUSTED)
        self.path.chmod(0o602)
        self.refused(install_restore.UNTRUSTED)
        self.path.chmod(0o600)
        with patch.object(installer_io, "ROOT_UID", os.getuid() + 1):  # Another account's file and directories.
            self.refused(install_restore.UNTRUSTED)
        (self.root / "run").chmod(0o770)
        self.refused(install_restore.UNTRUSTED)
        (self.root / "run").chmod(0o700)
        # Never through a link: the file itself, or a directory on the way.
        target = self.root / "run/target.json"
        self.path.rename(target)
        self.path.symlink_to(target)
        self.refused(install_restore.UNTRUSTED)
        (self.root / "linked").symlink_to(self.root / "run")
        self.path = self.root / "linked/target.json"
        self.refused(install_restore.UNTRUSTED)

    def test_not_a_regular_file(self):
        os.mkfifo(self.path, 0o600)  # Refused without waiting for a writer.
        self.refused(install_restore.UNTRUSTED)
        self.path.unlink()
        self.path.mkdir(mode=0o700)
        self.refused(install_restore.UNTRUSTED)

    def test_a_path_that_is_not_plain_and_absolute(self):
        for path in ("run/restore.json", f"{self.root}/run/../run/restore.json", "/elsewhere/restore.json"):
            with self.subTest(path=path), self.assertRaises(install_restore.Refused) as caught:
                install_restore.check(path, MANIFEST)
            self.assertEqual(str(caught.exception), install_restore.MALFORMED)

    def test_every_kind_of_malformed_file(self):
        malformed = {
            "too large": text(record()) + b" " * install_restore.LIMIT,
            "not UTF-8": b"\xff" + text(record()),
            "not JSON": b"{version: 1}",
            "two values": text(record()) + b"{}",
            "a duplicate key": text(record())[:-1] + b', "version": 1}',
            "NaN": text(record(version=1))[:-1].replace(b'"version": 1', b'"version": NaN') + b"}",
            "a list": text([record()]),
            "an unknown field": text({**record(), "settings": {}}),
            "an unknown Stargate field": text(record(build="")),
            "no version": text(record(version=None)),
            "no Stargate build": text(record(stargate=None)),
            "no receipt": text(record(receipt=None)),
            "version 2": text(record(version=2)),
            "version true": text(record(version=True)),
            "version as text": text(record(version="1")),
            "version 1.0": text(record())[:-1].replace(b'"version": 1', b'"version": 1.0') + b"}",
            "a short manifest": text(record(manifest="a" * 63)),
            "a manifest in capitals": text(record(manifest="A" * 64)),
            "a plain HTTP repository": text(record(repository="http://example.com/fleet/stargate.git")),
            "a repository host in capitals": text(record(repository="https://Example.com/fleet/stargate.git")),
            "a local path": text(record(repository="/srv/stargate")),
            "a short commit": text(record(commit=COMMIT[:12])),
            "a commit that is not text": text(record(commit=1)),
            "another commit's directory": text(record(directory=stargate_source.checkout_path(
                Path("/"), REPOSITORY, "f" * 40).name + "-1")),
            "a directory with a slash": text(record(directory=record()["stargate"]["directory"] + "/x")),
            "the selector's name alone": text(record(directory=stargate_source.checkout_path(
                Path("/"), REPOSITORY, COMMIT).name + "-")),
            "a parent directory": text(record(directory="..")),
            "a short receipt": text(record(receipt="e" * 40)),
        }
        for kind, data in malformed.items():
            with self.subTest(kind=kind):
                self.write(data)
                self.refused(install_restore.MALFORMED)

    def test_another_installer_version(self):
        self.write(text(record(manifest="0" * 64)))
        self.refused(install_restore.OTHER_VERSION)

    def test_the_command_names_the_kind_and_never_quotes_the_file(self):
        secret = "do-not-show-" + "1" * 20
        self.write(text({**record(), secret: secret}))
        code = ("import sys, os; sys.path.insert(0, sys.argv[1]); import installer_io; from pathlib import Path; "
                "installer_io.ROOT_UID = os.getuid(); installer_io.ROOT_DIRECTORY = Path(sys.argv[2]); "
                "import install_restore; install_restore.main(sys.argv[3:])")
        result = subprocess.run([sys.executable, "-B", "-c", code, str(TREE / "lib"), str(self.root), "check",
                                 str(self.path)], capture_output=True, text=True, timeout=60)
        self.assertEqual((result.returncode, result.stdout, result.stderr),
                         (1, "", f"subspace-fleet: {install_restore.MALFORMED}\n"))


def restore_file(root, value=None, mode=0o600):
    (root / "restore").mkdir(mode=0o700, exist_ok=True)
    path = root / "restore/restore.json"
    path.write_bytes(text(value or record()))
    path.chmod(mode)


def calls_of(run):
    return [call for call in run["calls"] if call[0] != "dpkg"]


class Refusals(unittest.TestCase):
    """Every other action or mode is refused before anything is read or written, as is a file the check refuses."""

    def run_install(self, arguments, **options):
        return install_trace.install_run(TREE, arguments=arguments, installed=True, before=restore_file, **options)

    def assert_untouched(self, run, message):
        self.assertEqual(run["code"], 1, run["stderr"])
        self.assertIn(message, run["stderr"])
        self.assertFalse(any(path.startswith("lock/") for path, *_ in run["files"]), "no lock taken")
        self.assertFalse(any(path.startswith(("state/", "opt/lib/")) and not path.endswith(".py")
                             for path, *_ in run["files"]), "nothing written")

    def test_every_other_action_and_mode_is_refused_before_anything_runs(self):
        restore = ["--restore", "<root>/restore/restore.json"]
        only = "A restore is only for a real install.sh upgrade, with no other mode."
        cases = {
            "the default action": (restore, only),
            "install": (["install", *restore], only),
            "uninstall": (["uninstall", *restore], only),
            "prepare-engineer-sudo": (["prepare-engineer-sudo", *restore], only),
            "a dry run": (["upgrade", "--dry-run", *restore], only),
            "a reapply": (["upgrade", "--reapply", *restore], only),
            "--no-systemd": (["upgrade", "--no-systemd", *restore], only),
            # Refused by the check that came first: a staged checkout is for a dry run.
            "a chosen Stargate checkout": (["upgrade", "--stargate-checkout", "<root>/input", *restore],
                                           "A staged checkout needs a dry run."),
            "two restore files": (["upgrade", *restore, *restore], "Specify only one restore file."),
            "--prune-secrets": (["upgrade", "--prune-secrets", "--secrets-dir", "<root>/input/secrets", *restore],
                                "A restore neither prunes secrets nor verifies toolchains."),
            "--verify-toolchains": (["upgrade", "--verify-toolchains", *restore],
                                    "A restore neither prunes secrets nor verifies toolchains."),
            "prepare-stargate": (["prepare-stargate", "<root>/input", "<root>/out", "--config",
                                  "<root>/input/fleet.json", "--secrets", "<root>/input/fleet.secrets.json",
                                  *restore], "A restore is only for install.sh upgrade."),
            "apply-prepared": (["apply-prepared", "<root>/input", *restore],
                               "A restore is only for install.sh upgrade."),
        }
        for name, (arguments, message) in cases.items():
            with self.subTest(name):
                run = self.run_install(arguments)
                self.assertEqual(run["calls"], [], "nothing ran, not even a read of the host")
                self.assert_untouched(run, message)

    def test_a_refused_file_stops_the_run_after_its_check_alone(self):
        cases = {
            "missing": (lambda root: None, install_restore.MISSING),
            "group-writable": (lambda root: restore_file(root, mode=0o660), install_restore.UNTRUSTED),
            "malformed": (lambda root: restore_file(root, {**record(), "extra": 1}), install_restore.MALFORMED),
            "another installer's": (lambda root: restore_file(root, record(manifest="0" * 64)),
                                    install_restore.OTHER_VERSION),
        }
        for name, (prepare, message) in cases.items():
            with self.subTest(name):
                run = install_trace.install_run(TREE, arguments=["upgrade", "--restore", "<root>/restore/restore.json"],
                                                installed=True, before=prepare)
                self.assertEqual([call[2] for call in run["calls"]], ["<root>/installer/lib/install_restore.py"])
                self.assert_untouched(run, message)
                self.assertIn("The restore stopped before changing anything.", run["stderr"])
                self.assertNotIn('"extra"', run["stderr"] + run["stdout"])


COLLECTOR = runtime.USAGE_COLLECTOR_UNITS[0]
CHECK = ["<root>/opt/lib/runtime.py", "check-usage-collection"]
GOOD = {"accounts": [{"provider": "claude", "status": "ok", "observedAt": 1, "windows": []},
                     {"provider": "codex", "status": "unavailable", "observedAt": 1, "windows": []}]}


class FirstUsageCollection(unittest.TestCase):
    """After the cutover, a fleet with the collector checks that one run published the proxy's account list, and only
    ever warns."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.units = self.root / "units"
        self.units.write_text(f"subspace-fleet-proxy.service\n{COLLECTOR}\nsubspace-fleet-usage-collect.timer\n")
        self.snapshot = self.root / "balances.json"
        for name, value in (("UNITS", self.units), ("USAGE_SNAPSHOT", self.snapshot)):
            patcher = patch.object(runtime, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def check(self, *runs):
        """check_usage_collection's result and stderr, the nth systemctl start doing runs[n] (or the last one): a
        return code, after writing its snapshot if it is a callable, or an exception to raise."""
        now, calls = [0.0], []

        def run(argv, **options):
            calls.append((argv, options["timeout"]))
            outcome = runs[min(len(calls), len(runs)) - 1]
            if isinstance(outcome, BaseException):
                raise outcome
            if callable(outcome):
                outcome = outcome()
            return subprocess.CompletedProcess(argv, outcome)

        def sleep(seconds):
            now[0] += seconds

        error = StringIO()
        with patch.object(sys, "stderr", error):
            result = runtime.check_usage_collection(run=run, clock=lambda: now[0], sleep=sleep)
        self.calls = calls
        return result, error.getvalue()

    def write(self, value=GOOD, *, raw=None):
        def publish():
            self.snapshot.unlink(missing_ok=True)
            self.snapshot.write_bytes(raw if raw is not None else json.dumps(value).encode())
            return 0
        return publish

    def assert_warned(self, outcome):
        self.assertEqual(outcome, (False, runtime.USAGE_CHECK_WARNING + "\n"))
        self.assertLessEqual(len(self.calls), runtime.USAGE_CHECK_SECONDS // runtime.USAGE_CHECK_RETRY + 1)

    def test_a_published_account_list_is_silent(self):
        self.assertEqual(self.check(self.write()), (True, ""))
        self.assertEqual(self.calls[0][0], ["systemctl", "start", "--", COLLECTOR])

    def test_a_provider_without_an_account_or_only_unavailable_entries_still_count(self):
        fresh = {"accounts": [{"provider": "codex", "status": "unavailable", "observedAt": 1, "windows": []}]}
        self.assertEqual(self.check(self.write(fresh)), (True, ""))
        # Signed in, but every request to the providers failed: the proxy's list was read, as v0.57.0 also accepted.
        failing = {"accounts": [{**entry, "status": "unavailable"} for entry in GOOD["accounts"]]}
        self.assertEqual(self.check(self.write(failing)), (True, ""))

    def test_one_miss_then_a_published_list_is_silent(self):
        self.assertEqual(self.check(self.write({"accounts": []}), self.write()), (True, ""))
        self.assertEqual(len(self.calls), 2)

    def test_every_unpublished_reading_warns_once_at_the_end(self):
        old = self.snapshot

        def stale():
            old.write_text(json.dumps(GOOD))
            os.utime(old, ns=(0, 0))  # Left over from before the install.
            return 0

        def link():
            target = self.root / "target.json"
            target.write_text(json.dumps(GOOD))
            old.unlink(missing_ok=True)
            old.symlink_to(target)
            return 0

        cases = {"a failed start": 1, "a start that never returns": subprocess.TimeoutExpired("systemctl", 45),
                 "systemctl missing": FileNotFoundError("systemctl"),
                 "a whole reading that failed": self.write({"status": "unavailable", "accounts": []}),
                 "an old snapshot": stale, "a link": link, "a malformed file": self.write(raw=b"{not json"),
                 "no accounts list": self.write({"pluginAccounts": []}), "not an object": self.write([GOOD]),
                 "an oversized file": self.write(raw=b" " * runtime.USAGE_SNAPSHOT_LIMIT + json.dumps(GOOD).encode()),
                 "no snapshot at all": 0}
        for name, outcome in cases.items():
            with self.subTest(name):
                self.snapshot.unlink(missing_ok=True)
                self.assert_warned(self.check(outcome))
                self.assertTrue(all(timeout <= runtime.USAGE_CHECK_SECONDS for _, timeout in self.calls))

    def test_without_the_collector_nothing_runs(self):
        self.units.write_text("subspace-fleet-proxy.service\n")
        self.assertEqual(self.check(AssertionError("started")), (True, ""))
        self.units.unlink()
        self.assertEqual(self.check(AssertionError("started")), (True, ""))

    def test_install_sh_s_own_line_never_fails_with_standard_error_closed_or_full(self):
        line = next(text.strip() for text in (TREE / "install.sh").read_text().splitlines()
                    if "check-usage-collection" in text and not text.lstrip().startswith("#"))
        self.assertEqual(line, 'python3 "$app/lib/runtime.py" check-usage-collection || true')
        app = self.root / "app"
        (app / "lib").mkdir(parents=True)
        # A stand-in for the installed runtime.py: the real one with its paths in this fixture, and a recording
        # systemctl that fails first on the child's PATH.
        (app / "lib/runtime.py").write_text(
            f"import sys; sys.path[0] = {str(TREE / 'lib')!r}\nimport runtime\nfrom pathlib import Path\n"
            f"runtime.UNITS = Path({str(self.units)!r}); runtime.USAGE_SNAPSHOT = Path({str(self.snapshot)!r})\n"
            "runtime.USAGE_CHECK_SECONDS = 1\n"
            "runtime.main(sys.argv[1:])\n")
        stubs, calls = self.root / "bin", self.root / "systemctl-calls"
        stubs.mkdir()
        (stubs / "systemctl").write_text(f'#!/bin/sh\necho "$*" >> {calls}\nexit 1\n')
        (stubs / "systemctl").chmod(0o755)
        for close in ("", "2>&-", "2>/dev/full"):
            with self.subTest(close or "a pipe"):
                calls.unlink(missing_ok=True)
                program = f"set -euo pipefail\napp={app}\n{'exec ' + close if close else ''}\n{line}\necho installed\n"
                result = subprocess.run(["bash", "-c", program], capture_output=True, text=True, timeout=60,
                                        env={"PATH": f"{stubs}:{Path(sys.executable).parent}:/usr/bin:/bin"})
                self.assertEqual(calls.read_text(), f"start -- {COLLECTOR}\n", "only the fixture's systemctl ran")
                self.assertEqual((result.returncode, result.stdout), (0, "installed\n"), result.stderr)
                self.assertEqual(result.stderr, "" if close else runtime.USAGE_CHECK_WARNING + "\n")

    def test_the_install_paths_that_run_it(self):
        environment = {"TRACE_UNITS": " ".join((*install_trace.UNITS, *runtime.USAGE_COLLECTOR_UNITS)),
                       "TRACE_ONESHOT": COLLECTOR}
        fleet = ["--config", "<root>/input/fleet.json"]
        paths = {  # name: (arguments, installed before, whether it checks)
            "fresh install": (["install", *fleet], False, True),
            "upgrade": (["upgrade"], True, True),
            "reapply": (["upgrade", "--reapply"], True, True),
            "restore": (["upgrade", "--restore", "<root>/restore/restore.json"], True, True),
            "--no-systemd": (["upgrade", "--no-systemd"], True, False),
            "dry run": (["upgrade", "--dry-run"], True, False),
        }
        for name, (arguments, installed, checks) in paths.items():
            with self.subTest(name):
                run = install_trace.install_run(TREE, arguments=arguments, installed=installed,
                                                environment=environment, before=restore_file)
                self.assertEqual(run["code"], 0, run["stderr"])
                calls = calls_of(run)
                checked = [index for index, call in enumerate(calls) if call[1:3] == CHECK]
                self.assertEqual(len(checked), int(checks))
                if checks:
                    activated = next(index for index, call in enumerate(calls) if "activate-stargate" in call)
                    self.assertGreater(checked[0], activated, "only once the gateway that reads the snapshot runs")
                # The oneshot has no [Install], as runtime renders it: it is never in the strict activation batch.
                self.assertFalse([call for call in calls if call[0] == "systemctl" and COLLECTOR in call])


class UsageGuardStateFile(unittest.TestCase):
    """With the collector, Stargate refuses a guard state file that is a link or has other links: so does the install,
    before it collects the install inputs or renders the fleet."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state = Path(folder.name)
        patcher = patch.object(runtime, "STATE", self.state)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.path = runtime.usage_guard_file()
        self.path.parent.mkdir()

    def refused(self, collector=True):
        with patch.object(runtime, "collects_usage", return_value=collector):
            try:
                runtime.require_usage_guard_state({}, None)
            except Invalid as error:
                return str(error)
        return None

    def test_only_a_regular_file_with_one_link_or_none_passes(self):
        message = (f"The usage guard's state file {self.path} is not a regular file with one link, which Stargate's "
                   "quota snapshots refuse. Replace it with a regular file that has the same contents, then run the "
                   "installer again.")
        self.assertIsNone(self.refused(), "missing")
        self.path.write_text('{"policy": "fixture"}\n')
        self.assertIsNone(self.refused(), "regular")
        other = self.state / "quota-elsewhere.json"
        os.link(self.path, other)
        self.assertEqual(self.refused(), message, "hard link")
        self.assertIsNone(self.refused(collector=False), "no collector, no refusal")
        other.unlink()
        self.path.rename(other)
        self.path.symlink_to(other)
        self.assertEqual(self.refused(), message, "symlink")
        self.assertIsNone(self.refused(collector=False), "no collector, no refusal")
        self.assertEqual(other.read_text(), '{"policy": "fixture"}\n', "nothing changed")

    def test_both_entries_refuse_before_the_install_inputs_or_the_fleet_render(self):
        self.path.symlink_to(self.state / "missing.json")
        cfg = {"stargate": {"repo": "https://example.com/stargate.git", "ref": "a" * 40}}
        with patch.object(runtime, "collects_usage", return_value=True), \
                patch.object(runtime, "stargate_features"), patch.object(runtime, "require_stargate_capabilities"), \
                patch.object(runtime.stargate_source_tools, "stage_pin"), \
                patch.object(runtime, "collect_install_inputs") as collect:
            with self.assertRaisesRegex(Invalid, "usage guard's state file"):
                runtime.stage_and_check(cfg, None, stage=self.state)
            collect.assert_not_called()
        with patch.object(runtime, "collects_usage", return_value=True), \
                patch.object(runtime, "before_engineer_render"), \
                patch.object(runtime, "require_stargate_capabilities"), \
                patch.object(runtime, "resolve_hosts") as hosts, patch.object(runtime, "render_fleet") as fleet:
            with self.assertRaisesRegex(Invalid, "usage guard's state file"):
                runtime.render(cfg, {}, Mock())
            hosts.assert_not_called()
            fleet.assert_not_called()


    def test_a_restore_finishes_with_one_warning_and_the_same_fleet_s_upgrade_is_refused(self):
        self.path.symlink_to(self.state / "missing.json")
        cfg = {"stargate": {"repo": "https://example.com/stargate.git", "ref": "a" * 40}}
        warning = (f"subspace-fleet: warning: the usage guard's state file {self.path} is not a regular file with one "
                   "link, which Stargate's quota snapshots refuse; the usage guard cannot change its policy until it "
                   "is replaced with a regular file that has the same contents.\n")
        error = StringIO()
        with patch.object(runtime, "collects_usage", return_value=True), \
                patch.object(runtime, "stargate_features"), patch.object(runtime, "require_stargate_capabilities"), \
                patch.object(runtime.stargate_source_tools, "StagedStargate"), \
                patch.object(runtime.stargate_source_tools, "stage_pin"), \
                patch("install_restore.build_path"), patch.object(runtime, "before_engineer_render"), \
                patch.object(runtime, "after_engineer_render"), patch.object(runtime, "resolve_hosts"), \
                patch.object(runtime, "render_fleet") as fleet, patch.object(sys, "stderr", error):
            # A restore's prepare and render, as install.sh upgrade --restore runs them.
            runtime.stage_and_check(cfg, None, stage=self.state, restore={"fixture": "restore"})
            runtime.render(cfg, {}, Mock(), restore=True)
            fleet.assert_called_once()
            self.assertEqual(error.getvalue(), warning)
            # The same fleet's normal upgrade is refused, in prepare and in render.
            with self.assertRaisesRegex(Invalid, "usage guard's state file"):
                runtime.stage_and_check(cfg, None, stage=self.state)
            with self.assertRaisesRegex(Invalid, "usage guard's state file"):
                runtime.render(cfg, {}, Mock())
        self.assertTrue(self.path.is_symlink(), "nothing changed")

    def test_a_state_file_that_cannot_be_looked_at_is_left_to_the_real_run(self):
        # A plan's account that cannot look into the state directory: nothing to refuse here.
        guarded = Mock()
        guarded.lstat.side_effect = PermissionError(13, "Permission denied")
        with patch.object(runtime, "collects_usage", return_value=True), \
                patch.object(runtime, "usage_guard_file", return_value=guarded):
            runtime.require_usage_guard_state({}, None)
            runtime.require_usage_guard_state({}, None, restore=True)
        guarded.lstat.assert_called()

class RestoreRun(unittest.TestCase):
    """A restore against the normal upgrade fixture, with its extra checks and options."""

    @classmethod
    def setUpClass(cls):
        cls.upgrade = install_trace.install_run(TREE, "upgrade")

    def restore(self, environment=None):
        return install_trace.install_run(TREE, arguments=["upgrade", "--restore", "<root>/restore/restore.json"],
                                         installed=True, before=restore_file, environment=environment)

    def expected(self, upgrade):
        """The calls of a restore run of the same fixture as upgrade: its two checks and its options added."""
        expected = []
        for call in calls_of(upgrade):
            if call[1:3] == ["<scratch>/payload/subspace-installer/lib/runtime.py", "prepare"]:
                call = [*call[:5], "--reapply", "--restore", "<root>/restore/restore.json", *call[5:]]
            elif call[1:3] in (["<root>/opt/lib/runtime.py", "render"], ["<root>/opt/lib/runtime.py", "commission"]):
                call = [*call[:5], "--restore", *call[5:]]
            elif call[1:3] == ["<root>/opt/lib/runtime.py", "activate-stargate"]:
                call = [*call[:3], "--restore", *call[3:]]
            elif call[2:4] == ["<root>/opt/lib/engineer_admission.py", "publish"]:
                call = [*call, "--reapply"]
            elif call[:3] in (["systemctl", "restart", "--"], ["systemctl", "start", "--"]) and any(
                    unit.startswith("subspace-fleet-engine-") for unit in call):
                # The engines queued first (EngineStart), then the strict call, then each engine's state.
                engines = [unit for unit in call[3:] if unit.startswith("subspace-fleet-engine-")]
                if not any(call[1:3] == ["show", "--property=InvocationID"] for call in expected):
                    # Once per run, before its first engine request.
                    expected.extend(["systemctl", "show", "--property=InvocationID", "--value", "--", unit]
                                    for unit in engines)
                expected.append(["systemctl", "--no-block", call[1], "--", *engines])
                expected.append([*call[:3], *(unit for unit in call[3:] if unit not in engines)])
                expected.extend(["systemctl", "is-active", "--", unit] for unit in engines)
                continue
            expected.append(call)
        first = ["python3", "-B", "<root>/installer/lib/install_restore.py", "check", "<root>/restore/restore.json", "--build"]
        second = ["python3", "-B", "<scratch>/payload/subspace-installer/lib/install_restore.py", "check",
                  "<root>/restore/restore.json", "--manifest", "<scratch>/installer-payload.sha256", "--build"]
        snapshot = next(index for index, call in enumerate(expected) if "--snapshot" in call)
        return [first, *expected[:snapshot + 1], second, *expected[snapshot + 1:]]

    def test_a_restore_differs_from_an_upgrade_only_in_its_checks_and_options(self):
        run = self.restore()
        self.assertEqual(run["code"], 0, run["stderr"])
        self.assertEqual(calls_of(run), self.expected(self.upgrade))
        self.assertEqual(run["files"], self.upgrade["files"], "the same files left")

    def test_a_restore_whose_commissioning_pins_a_captain_restarts_the_services_as_an_upgrade_does(self):
        upgrade = install_trace.install_run(TREE, "upgrade-commission-pins")
        run = self.restore({"TRACE_PIN": "1"})
        self.assertEqual(run["code"], 0, run["stderr"])
        self.assertEqual(calls_of(run), self.expected(upgrade))
        self.assertEqual(sum(call[1:3] == ["<root>/opt/lib/runtime.py", "check"] for call in calls_of(run)), 2)

    def test_a_restore_that_cannot_register_reports_it_and_carries_on(self):
        run = self.restore({"TRACE_FAIL": "register"})
        self.assertEqual(run["code"], 0, run["stderr"])
        self.assertIn("fleet registration failed; the restore carries on", run["stderr"])
        self.assertEqual(calls_of(run)[-1][3:], ["finish"], "everything after registration still ran")
        self.assertTrue(run["stdout"].endswith("Fleet installation complete.\n"))

    def test_restore_restarts_a_running_gateway_even_if_selector_and_settings_did_not_change(self):
        run = self.restore({"TRACE_CHECK_PUBLISH_PENDING": "1"})
        self.assertEqual(run["code"], 0, run["stderr"])
        restarts = [call for call in run["calls"] if call[0] == "systemctl" and "restart" in call[1:3]]
        self.assertEqual(restarts, [
            ["systemctl", "--no-block", "restart", "--", "subspace-fleet-engine-alpha.service"],
            ["systemctl", "restart", "--", "subspace-fleet-proxy.service", "subspace-fleet-gateway.service"],
        ])

    def test_interrupted_restore_leaves_the_restart_marker_for_the_next_upgrade(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            install_trace.prepared_root(root, installed=True)
            (root / "state").rmdir()  # Publication must not depend on a pre-existing state directory.
            restore_file(root)
            script = install_trace.sandbox_script(TREE, root)
            stopped = install_trace.run_installer(TREE, root, script, ["upgrade", "--restore", "<root>/restore/restore.json"],
                                                  {"TRACE_CHECK_PUBLISH_PENDING": "1", "TRACE_FAIL": "render"})
            self.assertEqual(stopped["code"], 1, stopped["stderr"])
            self.assertTrue(any(call[2:3] == ["publish-stargate"] for call in stopped["calls"]))
            self.assertTrue(any(call[2:3] == ["render"] for call in stopped["calls"]), stopped["stderr"])
            restart = ["systemctl", "restart", "--", *install_trace.UNITS]
            self.assertNotIn(restart, stopped["calls"])
            marker = root / "state/pending"
            self.assertTrue(marker.is_file())
            retried = install_trace.run_installer(TREE, root, script, ["upgrade"], {"TRACE_CHECK_PUBLISH_PENDING": "1"})
            self.assertEqual(retried["code"], 0, retried["stderr"])
            self.assertIn(restart, retried["calls"])
            self.assertFalse(marker.exists())

    def test_bad_build_stops_before_lock_packages_admission_or_service_changes(self):
        run = self.restore({"TRACE_REFUSE_BUILD": "1"})
        self.assertEqual(run["code"], 1, run["stderr"])
        self.assertIn("The named Stargate build is missing.", run["stderr"])
        self.assertEqual(len(run["calls"]), 1)
        self.assertEqual(run["calls"][0][-1], "--build")
        self.assertFalse(any(path.startswith(("lock/", "state/")) for path, *_ in run["files"]))

    def test_build_that_disappears_while_waiting_for_the_lock_stops_before_prepare(self):
        run = self.restore({"TRACE_BUILD_GONE_AFTER_LOCK": "1"})
        self.assertEqual(run["code"], 1, run["stderr"])
        self.assertIn("The named Stargate build is missing.", run["stderr"])
        checks = [call for call in run["calls"] if any(arg.endswith("/install_restore.py") for arg in call[1:3])]
        self.assertEqual(len(checks), 2)
        self.assertIn("--manifest", checks[-1])
        self.assertEqual(run["calls"][-1], checks[-1])
        self.assertTrue(all(call[0] not in {"dpkg-query", "apt-get"} and
                            not {"prepare", "publish-stargate"}.intersection(call) for call in run["calls"]))

    def test_a_normal_run_still_stops_when_registration_or_a_refresh_fails(self):
        # As today: 76 after activation, 1 before it, when the cleanup stops the candidate gateways.
        for step, code, last in (("register", 76, ["fleetctl.py", "register"]),
                                 ("render", 1, ["python3", "<root>/opt/lib/runtime.py", "render"])):
            with self.subTest(step):
                run = install_trace.install_run(TREE, f"upgrade-{step}-fails")
                self.assertEqual(run["code"], code, run["stderr"])
                calls = [call for call in calls_of(run) if call[2:3] != ["stop-gateways"]]
                self.assertEqual(calls[-1][:len(last)], last, "nothing but the cleanup ran after the failure")
                self.assertNotIn("Fleet installation complete.", run["stdout"])


def run_workspaces(present, **settings):
    return install_trace.workspace_run(TREE, present=present, settings={"offline": True, **settings})


EVERYTHING = install_trace.WORKSPACES["existing"][0]


class OfflineWorkspaces(unittest.TestCase):
    """workspaces.prepare_workspaces in a restore: nothing reads a repository's URL."""

    def assert_offline(self, result):
        self.assertIsNone(result["error"])
        for call in result["calls"]:
            self.assertFalse({"fetch", "ls-remote"} & set(call), call)
            if "clone" in call:
                self.assertFalse(call[call.index("clone") + 1].startswith("https://"), call)

    def test_with_everything_on_disk_only_local_steps_run(self):
        result = run_workspaces(EVERYTHING, branches=True)
        self.assert_offline(result)
        self.assertEqual(result["missing"], [])
        self.assertTrue(any("hook" in call for call in result["calls"]), "hooks are still set")
        self.assertTrue(any("safe.directory" in " ".join(call) for call in result["calls"]), "trust is still set")

    def test_a_missing_mirror_is_reported_and_what_is_on_disk_is_used(self):
        present = [path for path in EVERYTHING if path != "repositories/public.git"]
        result = run_workspaces(present, branches=True)
        self.assert_offline(result)
        self.assertEqual(result["missing"], [["public", "mirror", None]])
        self.assertNotIn("repositories/public.git", result["left"])

    def test_a_missing_reference_is_cloned_from_the_mirror_on_disk_alone(self):
        present = [path for path in EVERYTHING if path != "references/rear/public"]
        result = run_workspaces(present, branches=True)
        self.assert_offline(result)
        clones = [call for call in result["calls"] if "clone" in call]
        self.assertEqual([call[call.index("clone") + 1:call.index("clone") + 3] for call in clones],
                         [["<root>/repositories/public.git", "<root>/references/rear/public"]])
        self.assertEqual(result["missing"], [])
        # Without the mirror too, it is reported, and so is the rear admiral's missing reference.
        present = [path for path in present if path != "repositories/public.git"]
        result = run_workspaces(present, branches=True)
        self.assert_offline(result)
        self.assertEqual(result["missing"], [["public", "mirror", None], ["public", "reference", "rear"]])

    def test_a_missing_private_checkout_and_reference_are_reported_never_cloned(self):
        present = [path for path in EVERYTHING if "private" not in path]
        result = run_workspaces(present, branches=True)
        self.assert_offline(result)
        self.assertEqual(result["missing"], [["private", "reference", "rear"], ["private", "checkout", "alpha"],
                                             ["private", "checkout", "beta"]])
        self.assertFalse([path for path in result["left"] if "private" in path])

    def test_a_crew_worktree_that_needs_a_new_branch_without_a_mirror_is_reported(self):
        present = [path for path in EVERYTHING if path != "agents/alpha/worktrees/alpha-1/private"]
        result = run_workspaces(present, branches=False)
        self.assert_offline(result)
        self.assertEqual(result["missing"], [["private", "crew", "alpha-1"]])
        # With the mirror on disk, a public repository's new crew branch starts at the mirror's HEAD.
        present = [path for path in EVERYTHING if path != "agents/alpha/worktrees/alpha-1/public"]
        result = run_workspaces(present, branches=False)
        self.assert_offline(result)
        self.assertEqual(result["missing"], [])
        self.assertIn("agents/alpha/worktrees/alpha-1/public", result["left"])

    def test_a_normal_refresh_still_reads_the_url_and_stops_when_it_fails(self):
        result = install_trace.workspace_run(TREE, "existing")
        self.assertTrue(any("ls-remote" in call for call in result["calls"]))
        self.assertEqual(install_trace.workspace_run(TREE, "fetch-fails")["error"], "CalledProcessError")


# A fault an officer or crew member can cause in their own checkout, as the fake Git meets it, and what the
# restore reports for it.
FAULTS = {
    "a changed origin": ({"origins": {**install_trace.ORIGINS,
                                      "<root>/agents/alpha/workspace/public": "https://example.com/fork.git"}},
                         [["public", "checkout problem", "alpha"], ["public", "crew blocked", "alpha-1"],
                          ["public", "crew blocked", "alpha-2"]]),
    "a checkout without .git": ({"faults": [["remote", "<root>/agents/alpha/workspace/public"]]},
                                [["public", "checkout problem", "alpha"], ["public", "crew blocked", "alpha-1"],
                                 ["public", "crew blocked", "alpha-2"]]),
    "a crew path that is not a worktree": ({"unregistered": ["agents/alpha/worktrees/alpha-1/public"]},
                                           [["public", "crew problem", "alpha-1"]]),
    "a failing hook step": ({"faults": [["hook", "<root>/agents/alpha/workspace/private/.git"]]},
                            [["private", "checkout problem", "alpha"], ["private", "crew blocked", "alpha-1"],
                             ["private", "crew blocked", "alpha-2"]]),
    "a reference with a changed origin": ({"origins": {**install_trace.ORIGINS,
                                                       "<root>/references/rear/private": "https://example.com/f.git"}},
                                          [["private", "reference problem", "rear"]]),
}


class CheckoutProblems(unittest.TestCase):
    """One officer's or crew member's checkout never stops a restore: it is reported, left as it is, and the rest is
    prepared. The same faults still stop a normal run."""

    def prepared(self, result):
        """The checkouts and worktrees that went through their last local step."""
        done = set()
        for call in result["calls"]:
            if "hook" in call:
                done.add(call[call.index("hook") + 1].removesuffix("/.git"))
            if call[-3:-1] == ["rev-parse", "--path-format=absolute"] or "--git-common-dir" in call:
                done.add(call[call.index("-C") + 1])
        return done

    def test_each_fault_is_reported_and_everything_else_is_prepared(self):
        healthy = self.prepared(run_workspaces(EVERYTHING, branches=True))
        for name, (settings, reported) in FAULTS.items():
            with self.subTest(name):
                result = run_workspaces(EVERYTHING, branches=True, **settings)
                self.assertIsNone(result["error"])
                self.assertEqual(result["missing"], reported)
                broken = {f"<root>/agents/{'alpha' if who.startswith('alpha') else who}/"
                          f"{'worktrees/' + who if '-' in who else 'workspace'}/{repo}"
                          for repo, kind, who in reported if who != "rear"}
                self.assertLessEqual(healthy - self.prepared(result), broken, "everything else is still prepared")
                normal = install_trace.workspace_run(TREE, present=EVERYTHING, settings={"branches": True,
                                                                                         **settings})
                self.assertIsNotNone(normal["error"], "a normal run still stops")

    def test_one_crew_worktree_that_fails_does_not_skip_the_others(self):
        result = run_workspaces(EVERYTHING, branches=True, unregistered=["agents/alpha/worktrees/alpha-1/public"])
        self.assertEqual(result["missing"], [["public", "crew problem", "alpha-1"]])
        self.assertIn("<root>/agents/alpha/worktrees/alpha-2/public", self.prepared(result))

    def test_a_damaged_mirror_fails_its_local_clones_alone(self):
        present = [path for path in EVERYTHING if not path.startswith(("references/rear/public",
                                                                       "agents/beta/workspace/public"))]
        result = run_workspaces(present, branches=True, faults=[["clone", "<root>/repositories/public.git"]])
        self.assertIsNone(result["error"])
        self.assertEqual(result["missing"], [["public", "reference problem", "rear"],
                                             ["public", "checkout problem", "beta"]])
        self.assertIn("<root>/agents/alpha/workspace/public", self.prepared(result), "on disk, so still prepared")
        self.assertNotIn("references/rear/public", result["left"], "a failed clone leaves nothing")
        normal = install_trace.workspace_run(TREE, present=present, settings={
            "branches": True, "faults": [["clone", "<root>/repositories/public.git"]]})
        self.assertEqual(normal["error"], "CalledProcessError")

    def test_a_programming_error_still_raises(self):
        workspaces = sys.modules.get("workspaces") or __import__("workspaces")
        with patch.object(workspaces, "member_checkout", side_effect=TypeError("bug")), \
                patch.object(workspaces, "trust_reference"), patch.object(workspaces, "check_origin"), \
                self.assertRaises(TypeError):
            with tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                (root / "references/public").mkdir(parents=True)
                (root / "cache/public.git").mkdir(parents=True)
                workspaces.restore_workspace("public", "https://example.com/public.git", root / "cache/public.git",
                                             [{"id": "rear"}, {"id": "alpha", "crew": []}], {"alpha": root / "a"},
                                             "repos", root / "references", root / "helper", False, [])

    def test_problems_are_reported_with_a_fixed_reason(self):
        out = StringIO()
        with redirect_stdout(out):
            runtime.report_restore({"repositories": {}, "members": [{"id": "rear"}]}, {}, Path("/"), {},
                                   [("public", "checkout problem", "alpha"), ("public", "crew problem", "alpha-1"),
                                    ("public", "crew blocked", "alpha-2"), ("private", "reference problem", "rear"),
                                    ("private", "out of time", "alpha-1")])
        self.assertEqual(out.getvalue().splitlines()[1:], [
            "subspace-fleet: restore left public: alpha's checkout has a problem and is left as it is.",
            "subspace-fleet: restore left public: crew member alpha-1's worktree has a problem and is left as it is.",
            "subspace-fleet: restore skipped public: crew member alpha-2's worktree, as its officer's checkout has a "
            "problem.",
            "subspace-fleet: restore left private: the rear admiral's reference checkout has a problem and is left as "
            "it is.",
            "subspace-fleet: restore skipped private: alpha-1's steps, as an earlier step for the same officer ran out "
            "of time.",
        ])


class Commission(unittest.TestCase):
    """runtime.commission in a restore: its render stays offline and silent, and one captain's failed session is a
    warning. Anything else still stops it, and a normal run is as it was."""

    def run_commission(self, outcomes, *, restore, render=None, marker=None):
        """commission over captains alpha, beta and gamma, each with crew, whose sessions.ensure gives outcomes[id]:
        True for a new pin (a new captain or a lost pin), False for one already in place, or an exception."""
        cfg = {"screenshots": False, "slug": "fleet", "repositories": {"public": {}},
               "members": [{"id": "rear", "role": "rear_admiral", "crew": [], "harness": {}},
                           *({"id": name, "role": "captain", "crew": [{"id": f"{name}-1"}], "harness": {}}
                             for name in ("alpha", "beta", "gamma"))]}
        prepared = Mock(generation=Path("/generation"))

        def ensure(_client, _store, expected, **_):
            outcome = outcomes[expected["title"].removeprefix("fleet/")]
            if isinstance(outcome, Exception):
                raise outcome
            return None, outcome

        engine = {"directory": "/d", "port": 1, "environment": {"OPENCODE_PASSWORD": "x"}}
        err, out = StringIO(), StringIO()
        with patch.object(runtime, "prepared_configuration", return_value=(prepared, cfg)), \
                patch.object(runtime, "stargate_features"), patch.object(runtime, "rear_root", return_value=False), \
                patch.object(runtime.sessions, "SessionRecord"), patch.object(runtime.sessions, "OpenCode"), \
                patch.object(runtime.sessions, "ensure", side_effect=ensure), \
                patch.object(runtime, "read_json", return_value=engine), patch.object(runtime, "session_model"), \
                patch.object(runtime, "captain_permissions"), \
                patch.object(runtime, "render", side_effect=render) as rendered, \
                patch("sys.stderr", err), redirect_stdout(out):
            commission = runtime.commission(False, prepared_stage=Path("/stage"), restart_marker=marker,
                                            **({"restore": True} if restore else {}))
            return commission, rendered, err.getvalue(), out.getvalue()

    def test_a_new_captain_and_a_lost_pin_are_rendered_offline_and_without_a_second_report(self):
        with tempfile.TemporaryDirectory() as folder:
            marker = Path(folder) / "restart"
            _, rendered, err, out = self.run_commission({"alpha": True, "beta": True, "gamma": False}, restore=True,
                                                        marker=marker)
            self.assertTrue(marker.exists(), "the services restart to load the pins")
        self.assertEqual(rendered.call_count, 1)
        self.assertEqual((rendered.call_args.kwargs["restore"], rendered.call_args.kwargs["restore_report"]),
                         (True, False))
        self.assertIn("Pinned the root session of alpha, beta.", out)
        self.assertEqual(err, "")

    def test_the_render_passes_both_on_and_offline_reads_no_url(self):
        with patch.object(runtime, "before_engineer_render"), patch.object(runtime, "after_engineer_render"), \
                patch.object(runtime, "require_stargate_capabilities"), patch.object(runtime, "render_fleet") as fleet:
            runtime.render({}, {}, Mock(), install=False, restore=True, restore_report=False)
        self.assertEqual((fleet.call_args.kwargs["restore"], fleet.call_args.kwargs["restore_report"]), (True, False))
        with patch.object(runtime, "reconcile_workspaces") as reconcile, \
                patch.object(runtime, "report_restore") as reported:
            runtime.restore_workspaces({}, {}, None, {}, Path("/"), report=True)
            self.assertEqual(reconcile.call_args.kwargs["offline"], [], "offline: no repository URL is read")
            self.assertTrue(reported.called)
            reconcile.reset_mock(), reported.reset_mock()
            # Commission's render: the workspaces are not visited again, so no time limit is spent twice.
            runtime.restore_workspaces({}, {}, None, {}, Path("/"), report=False)
            self.assertFalse(reconcile.called or reported.called)

    def test_a_captain_whose_session_fails_is_a_warning_in_a_restore(self):
        outcomes = {"alpha": runtime.sessions.SessionError("engine at 127.0.0.1:1 did not answer: detail"),
                    "beta": Invalid("working directory /srv/beta/workspace/public is missing"), "gamma": True}
        _, rendered, err, _ = self.run_commission(outcomes, restore=True)
        self.assertEqual(err.splitlines(), [
            "subspace-fleet: warning: the restore could not pin Captain alpha's root session; the gateway serves the "
            "rest of the fleet.",
            "subspace-fleet: warning: the restore could not pin Captain beta's root session; the gateway serves the "
            "rest of the fleet."])
        self.assertEqual(rendered.call_count, 1, "the other captain is still pinned")

    def test_the_same_failures_still_stop_a_normal_run(self):
        outcomes = {"alpha": runtime.sessions.SessionError("did not answer"), "beta": Invalid("missing"),
                    "gamma": True}
        with self.assertRaises(Invalid) as caught:
            self.run_commission(outcomes, restore=False)
        self.assertEqual(str(caught.exception), "Captain alpha: did not answer Captain beta: missing The gateway keeps "
                         "serving the rest of the fleet without unpinned captains. Fix the cause and run the installer "
                         "again.")

    def test_a_failing_render_or_stage_or_bug_still_stops_a_restore(self):
        for name, failure, patched in (("render", Invalid("render failed"), "render"),
                                       ("stage", Invalid("bad stage"), "prepared_configuration"),
                                       ("bug", TypeError("bug"), "render")):
            with self.subTest(name), self.assertRaises(type(failure)):
                if patched == "render":
                    self.run_commission({"alpha": True, "beta": False, "gamma": False}, restore=True,
                                        render=failure)
                else:
                    with patch.object(runtime, "prepared_configuration", side_effect=failure):
                        runtime.commission(False, prepared_stage=Path("/stage"), restore=True)
        outcomes = {"alpha": TypeError("bug"), "beta": True, "gamma": True}
        with self.assertRaises(TypeError):
            self.run_commission(outcomes, restore=True)

    def test_only_the_prepared_stage_takes_restore(self):
        for tail, restore in ((["--prepared-stage", "/s", "--restore", "false", "/m"], True),
                              (["--prepared-stage", "/s", "false", "/m"], False)):
            with self.subTest(restore=restore), patch.object(runtime, "commission") as called:
                runtime.run_command("commission", tail)
            self.assertEqual(called.call_args.kwargs.get("restore", False), restore)
            self.assertEqual(called.call_args.kwargs["restart_marker"], Path("/m"))


DEAD = "subspace-fleet-engine-alpha.service"


MODEL = {"providerID": "fixture", "id": "model"}
PERMISSIONS = [{"action": "*", "resource": "*", "effect": "deny"}]


class Engine(ThreadingHTTPServer):
    """A captain's OpenCode engine on loopback. It answers the session GET with self.session (404 while None), or
    with self.broken's raw bytes; with hold set it never answers anything else, as an engine whose checkout makes
    Git hang, and with drop it closes the connection instead. Otherwise it creates, updates and switches the session
    as OpenCode does."""

    daemon_threads = True

    def __init__(self, session=None, *, hold=False, drop=False, broken=None):
        super().__init__(("127.0.0.1", 0), EngineHandler)
        self.session, self.hold, self.drop, self.broken = session, hold, drop, broken
        self.release, self.asked = threading.Event(), []
        threading.Thread(target=self.serve_forever, daemon=True).start()

    def stop(self):
        self.release.set()
        self.shutdown()
        self.server_close()

    def answer(self, handler):
        length = int(handler.headers.get("Content-Length") or 0)
        body = json.loads(handler.rfile.read(length)) if length else None
        self.asked.append((handler.command, handler.path))
        if handler.command != "GET" and (self.hold or self.drop):
            if self.hold:
                self.release.wait(10)
            handler.close_connection = True
            return
        if handler.command == "GET" and self.broken is not None:
            handler.wfile.write(self.broken)
            return
        if handler.command == "POST" and handler.path == "/api/session":
            self.session = {"id": body["id"], "agent": body["agent"], "location": body["location"],
                            "permissions": body["permissions"], "model": body["model"]}
        elif handler.command == "PATCH":
            self.session = {**self.session, "permissions": body["permissions"]}
        elif handler.path.endswith("/model"):
            self.session = {**self.session, "model": body["model"]}
        payload = json.dumps({"data": self.session}).encode()
        handler.send_response(404 if self.session is None else 200)
        handler.send_header("Content-Type", "application/json")
        handler.send_header("Content-Length", str(len(payload)))
        handler.end_headers()
        handler.wfile.write(payload)


class EngineHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):  # noqa: N802
        self.server.answer(self)

    do_POST = do_PATCH = do_GET  # noqa: N815


class StuckEngine(unittest.TestCase):
    """commission with real session records and real engines on loopback: in a restore, an engine that answers the
    session GET and then never answers (a create, a permissions update or a model switch), or answers with something
    cut short or not JSON, is that captain's failure, as a SessionError is. Captain beta's healthy engine is still
    pinned. Without --restore the same engine stops the run with the same error as before."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.sessions = self.root / "sessions"
        self.sessions.mkdir(mode=0o700)
        self.engines = {}

    def directory(self, name):
        return str(self.root / name / "workspace")

    def record(self, name, *, confirmed):
        """The record commission finds: alpha's reserved or pinned session, which its engine knows as session."""
        value = {"sessionID": f"ses_{name}0000", "directory": self.directory(name),
                 "project": str(self.root / "state/agents" / name / "workspace/public"), "agent": "build",
                 "crew": [f"{name}-1"], "confirmed": confirmed}
        (self.sessions / f"{name}{'' if confirmed else '.pending'}.json").write_text(json.dumps(value))
        return value

    def session(self, name, **changes):
        return {"id": f"ses_{name}0000", "agent": "build", "location": {"directory": self.directory(name)},
                "permissions": PERMISSIONS, "model": MODEL, **changes}

    def engine(self, name, **options):
        engine = self.engines[name] = Engine(**options)
        self.addCleanup(engine.stop)
        return engine

    def stuck(self, case):
        """alpha's engine and record for case: what it answers before it stops answering."""
        if case == "create":
            self.record("alpha", confirmed=False)
            return self.engine("alpha", hold=True)
        self.record("alpha", confirmed=True)
        changed = {"permissions": [{"action": "read", "resource": "*", "effect": "allow"}]} if case == "permissions" \
            else {"model": {"providerID": "fixture", "id": "other"}}
        return self.engine("alpha", session=self.session("alpha", **changed), hold=True)

    def settings(self, path, *_args, **_kwargs):
        name = Path(path).stem.removeprefix("engine-")
        if name not in self.engines:
            raise Invalid(f"Cannot read JSON from {path}.")
        return {"directory": self.directory(name), "port": self.engines[name].server_address[1],
                "environment": {"OPENCODE_PASSWORD": "fixture"}}

    def commission(self, *, restore, existing=False):
        cfg = {"screenshots": False, "slug": "fleet", "repositories": {"public": {}},
               "members": [{"id": name, "role": "captain", "crew": [{"id": f"{name}-1"}], "harness": {}}
                           for name in ("alpha", "beta")]}
        opencode = runtime.sessions.OpenCode
        err, out = StringIO(), StringIO()
        with patch.object(runtime, "prepared_configuration", return_value=(Mock(generation=Path("/g")), cfg)), \
                patch.object(runtime, "stargate_features"), patch.object(runtime, "rear_root", return_value=False), \
                patch.object(runtime, "SESSIONS", self.sessions), patch.object(runtime, "STATE", self.root / "state"), \
                patch.object(runtime.sessions, "OpenCode",
                             lambda url, password: opencode(url, password, timeout=0.3)), \
                patch.object(runtime, "read_json", side_effect=self.settings), \
                patch.object(runtime, "session_model", return_value=MODEL), \
                patch.object(runtime, "captain_permissions", return_value=PERMISSIONS), \
                patch.object(runtime, "render") as rendered, patch("sys.stderr", err), redirect_stdout(out):
            runtime.commission(False, existing=existing, prepared_stage=Path("/stage"),
                               **({"restore": True} if restore else {}))
        return rendered, err.getvalue()

    def warning(self, name):
        return (f"subspace-fleet: warning: the restore could not pin Captain {name}'s root session; the gateway serves "
                "the rest of the fleet.\n")

    def test_a_stuck_engine_is_one_warning_in_a_restore_and_the_next_captain_is_pinned(self):
        for case in ("create", "permissions", "model"):
            with self.subTest(case):
                self.setUp()
                engine = self.stuck(case)
                beta = self.engine("beta")
                rendered, err = self.commission(restore=True)
                self.assertEqual(err, self.warning("alpha"))
                self.assertEqual(engine.asked[-1][0], "PATCH" if case == "permissions" else "POST", "it was held")
                self.assertTrue((self.sessions / "beta.json").is_file(), "beta is pinned")
                self.assertEqual(beta.session["id"], json.loads((self.sessions / "beta.json").read_text())["sessionID"])
                self.assertEqual(rendered.call_count, 1)

    def test_a_create_that_timed_out_leaves_the_same_reservation_for_the_next_run(self):
        self.record("alpha", confirmed=False)
        engine = self.engine("alpha", hold=True)
        self.engine("beta")
        self.commission(restore=True)
        self.assertFalse((self.sessions / "alpha.json").exists())
        self.assertEqual(json.loads((self.sessions / "alpha.pending.json").read_text())["sessionID"], "ses_alpha0000")
        # The engine comes back, its create never made: the next ordinary run creates that same ID.
        engine.hold = False
        self.commission(restore=False)
        self.assertEqual(engine.session["id"], "ses_alpha0000")
        self.assertTrue(json.loads((self.sessions / "alpha.json").read_text())["confirmed"])

    def test_the_early_pass_skips_a_stuck_engine_silently_and_updates_the_next(self):
        for case in ("permissions", "model"):
            with self.subTest(case):
                self.setUp()
                self.stuck(case)
                self.record("beta", confirmed=True)
                beta = self.engine("beta", session=self.session("beta", permissions=[]))
                rendered, err = self.commission(restore=True, existing=True)
                self.assertEqual(err, "")
                self.assertIn(("PATCH", "/api/session/ses_beta0000"), beta.asked, "beta's policy still reaches it")
                self.assertEqual(rendered.call_count, 0)

    def test_an_answer_cut_short_or_not_json_or_a_dropped_create_is_the_engine_s_failure_in_a_restore(self):
        cut = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{\"data\""
        garbage = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 9\r\n\r\nnot json!"
        for name, options in (("cut short", {"broken": cut}), ("not JSON", {"broken": garbage}),
                              ("dropped", {"drop": True})):
            with self.subTest(name):
                self.setUp()
                self.record("alpha", confirmed=False)
                self.engine("alpha", **options)
                self.engine("beta")
                _, err = self.commission(restore=True)
                self.assertEqual(err, self.warning("alpha"))
                self.assertTrue((self.sessions / "beta.json").is_file())

    def test_without_restore_a_stuck_engine_stops_the_run_as_before(self):
        for case, existing in (("create", False), ("permissions", False), ("model", False),
                               ("permissions", True), ("model", True)):
            with self.subTest(case=case, existing=existing):
                self.setUp()
                self.stuck(case)
                self.engine("beta")
                with self.assertRaises(TimeoutError):
                    self.commission(restore=False, existing=existing)

    def test_a_record_that_cannot_be_written_still_stops_a_restore(self):
        self.stuck("create")
        self.engine("beta")  # No record yet: its reservation is written first.
        for error in (PermissionError(errno.EACCES, "fixture"), OSError(errno.ENOSPC, "fixture")):
            with self.subTest(errno.errorcode[error.errno]), \
                    patch.object(runtime.sessions.durable_file, "write_durable", side_effect=error), \
                    self.assertRaises(OSError) as caught:
                self.commission(restore=True)
            self.assertIs(caught.exception, error)

    def test_a_missing_engine_settings_file_is_still_that_captain_s_warning_in_a_restore(self):
        # As before this change: read_json turns it into Invalid, which a restore reports for that captain.
        self.engine("beta")
        _, err = self.commission(restore=True)
        self.assertEqual(err, self.warning("alpha"))
        self.assertTrue((self.sessions / "beta.json").is_file())


class EngineStart(unittest.TestCase):
    """A restore queues the officers' engines without waiting, then starts everything else strictly: one engine that
    is not active afterwards, as one whose officer's working directory is gone, waiting to restart, is a warning
    naming the officer, once."""

    def restore(self, environment):
        return install_trace.install_run(TREE, arguments=["upgrade", "--restore", "<root>/restore/restore.json"],
                                         installed=True, before=restore_file, environment=environment)

    def starts(self, run):
        return [call for call in run["calls"] if call[0] == "systemctl"
                and {"start", "restart"} & set(call[1:3])]

    def test_a_broken_engine_is_a_warning_and_the_restore_finishes(self):
        run = self.restore({"TRACE_DEAD": DEAD})
        self.assertEqual(run["code"], 0, run["stderr"])
        self.assertTrue(run["stdout"].endswith("Fleet installation complete.\n"))
        self.assertEqual(self.starts(run), [
            ["systemctl", "--no-block", "restart", "--", DEAD],
            ["systemctl", "restart", "--", "subspace-fleet-proxy.service", "subspace-fleet-gateway.service"]])
        self.assertEqual(run["stderr"].count("subspace-fleet: warning: the engine of alpha is not running; the rest "
                                             "of the fleet runs.\n"), 1)

    def test_a_second_start_after_commissioning_warns_no_more(self):
        run = self.restore({"TRACE_DEAD": DEAD, "TRACE_PIN": "1"})
        self.assertEqual(run["code"], 0, run["stderr"])
        self.assertEqual([call[1:] for call in self.starts(run)],
                         [["--no-block", "restart", "--", DEAD],
                          ["restart", "--", "subspace-fleet-proxy.service", "subspace-fleet-gateway.service"]] * 2)
        self.assertEqual(run["stderr"].count("the engine of alpha is not running"), 1, "warned once")

    def test_a_refused_engine_restart_names_the_engines_still_running_from_before(self):
        run = self.restore({"TRACE_REFUSE": "all"})
        self.assertEqual(run["code"], 0, run["stderr"])
        self.assertEqual(run["stderr"].count("subspace-fleet: warning: the engine of alpha was not started again; it "
                                             "still runs from before the restore.\n"), 1)
        shown = [call for call in run["calls"] if call[1:3] == ["show", "--property=InvocationID"]]
        self.assertEqual(len(shown), 2, "before the request, and after it only because it was refused")

    def test_a_refused_restart_with_a_dead_engine_names_it_as_not_running(self):
        run = self.restore({"TRACE_REFUSE": "all", "TRACE_DEAD": DEAD})
        self.assertEqual(run["code"], 0, run["stderr"])
        self.assertIn("the engine of alpha is not running", run["stderr"])
        self.assertNotIn("not started again", run["stderr"])

    def test_a_refusal_after_an_accepted_restart_names_nobody(self):
        # The first request restarts alpha; the second, after commissioning, is refused. Alpha runs the first's
        # invocation, which is new to this run: not "from before the restore".
        run = self.restore({"TRACE_REFUSE": "2", "TRACE_PIN": "1"})
        self.assertEqual(run["code"], 0, run["stderr"])
        self.assertNotIn("not started again", run["stderr"])
        shown = [call for call in run["calls"] if call[1:3] == ["show", "--property=InvocationID"]]
        self.assertEqual(len(shown), 2, "once before the run's first request, once after the refused one")

    def test_an_accepted_restart_after_a_refusal_names_it_once_and_rightly(self):
        # The first request is refused, so alpha still runs from before the restore and is named; the second
        # restarts it, and nothing more is said.
        run = self.restore({"TRACE_REFUSE": "1", "TRACE_PIN": "1"})
        self.assertEqual(run["code"], 0, run["stderr"])
        self.assertEqual(run["stderr"].count("the engine of alpha was not started again"), 1)

    def test_an_engine_with_no_invocation_before_is_never_called_old(self):
        run = self.restore({"TRACE_REFUSE": "all", "TRACE_NO_INVOCATION": DEAD})
        self.assertEqual(run["code"], 0, run["stderr"])
        self.assertNotIn("not started again", run["stderr"])

    def test_an_accepted_restart_names_nobody(self):
        run = self.restore({})
        self.assertNotIn("not started again", run["stderr"])
        shown = [call for call in run["calls"] if call[1:3] == ["show", "--property=InvocationID"]]
        self.assertEqual(len(shown), 1, "only the one taken before the request")

    def test_the_other_units_stay_strict(self):
        run = self.restore({"TRACE_DEAD": "subspace-fleet-gateway.service"})
        self.assertEqual(run["code"], 1)
        self.assertNotIn("is not running", run["stderr"])

    def test_engines_that_start_need_no_warning(self):
        run = self.restore({})
        self.assertEqual(run["code"], 0, run["stderr"])
        self.assertNotIn("warning", run["stderr"])

    def test_a_normal_upgrade_with_a_broken_engine_fails_as_before(self):
        run = install_trace.install_run(TREE, "upgrade-engine-dead")
        self.assertEqual(run["code"], 1, run["stderr"])
        self.assertEqual(self.starts(run), [["systemctl", "restart", "--", *install_trace.UNITS],
                                            ["systemctl", "start", "subspace-fleet-previews.service"]],
                         "one batch, as on main, then the preview publisher's restart on failure")


# A gateway's dashboard socket in its own process, logging each request line. It answers GET /, its own page, as
# the plan `page` says and every other request, GET /api/fleet, as `api` says; once the flag file exists, `after`
# replaces `api`. A plan is a comma list, the nth request taking the nth item (the last repeating): a status code,
# "hold" (never answer, as a gateway while an officer's engine is stuck), "slow502" (502 after 0.2 s) or "close".
# A page of "backlog" listens and never accepts.
GATEWAY_SERVER = r"""
import os, socket, sys, time
path, page, api, after, log, flag = sys.argv[1:7]
server = socket.socket(socket.AF_UNIX)
server.bind(path)
server.listen(16)
print("listening", flush=True)
held, asked = [], {True: 0, False: 0}
while page == "backlog":
    time.sleep(60)
while True:
    connection, _ = server.accept()
    line = connection.recv(65536).split(b"\r\n", 1)[0]
    with open(log, "ab") as stream:
        stream.write(line + b"\n")
    own = line.startswith(b"GET / ")
    plan = (page if own else after if after and os.path.exists(flag) else api).split(",")
    reply = plan[min(asked[own], len(plan) - 1)]
    asked[own] += 1
    if reply == "hold":
        held.append(connection)
        continue
    if reply == "slow502":
        time.sleep(0.2)
        reply = "502"
    if reply != "close":
        connection.sendall(b"HTTP/1.1 " + reply.encode() + b" Fixture\r\nContent-Length: 2\r\n\r\n{}")
    connection.close()
"""


class GatewayActivation(unittest.TestCase):
    """activate-stargate in a restore: a 2xx from /api/fleet passes at once, as before. Without one, gateways that run
    the selected generation, the primary's socket its own main process's and answering its own page, pass with one
    fixed warning when /api/fleet only times out or gets a 503, with the same main PIDs, from a first counted reading
    to a final one. An error or an unreached gateway starts the count again. A run without --restore is as it was."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.path = self.root / "dashboard.sock"
        self.flag = self.root / "final"
        self.generation = self.root / "generation"
        self.servers = []
        self.addCleanup(lambda: [self.stop(server) for server in self.servers])
        self.main_pid = 0
        self.same_bun = True

    def serve(self, page="200", api="hold", after=""):
        """A gateway process listening on the dashboard socket; it becomes the unit's main PID."""
        self.plans = page, api, after
        self.path.unlink(missing_ok=True)
        server = subprocess.Popen([sys.executable, "-c", GATEWAY_SERVER, str(self.path), page, api, after,
                                   str(self.root / "requests"), str(self.flag)], stdout=subprocess.PIPE, text=True)
        self.servers.append(server)
        self.assertEqual(server.stdout.readline(), "listening\n")
        self.main_pid = server.pid
        return server

    @staticmethod
    def stop(server):
        server.kill()
        server.wait()
        server.stdout.close()

    def restart(self):
        """systemd restarting the gateway: a new main process, on the same socket."""
        self.stop(self.servers[-1])
        self.serve(*self.plans)

    def requests(self, line):
        log = self.root / "requests"
        return log.read_bytes().splitlines().count(line) if log.exists() else 0

    def show(self, command, **_):
        return Mock(stdout=f"ActiveState=active\nMainPID={self.main_pid}\n")

    def ready(self, *, restore=True, during=None, before_final=None):
        """restore_gateway_ready over a 1.5 s wait, 0.5 s settle and 0.3 s probes, with during running alongside.
        The flag file appears, and before_final runs, just before the final reading."""
        checks = [runtime.GatewayCheck("ss-fleet-gateway", str(runtime.ETC / "gateway.json"))]
        reading = runtime.gateway_reading

        def flagged(*args, final=False, **kwargs):
            if final:
                self.flag.touch()
                if before_final:
                    before_final()
            return reading(*args, final=final, **kwargs)

        err = StringIO()
        with patch.object(runtime, "read_json", return_value={"dataDirectory": str(self.root)}), \
                patch.object(runtime, "gateway_record", return_value=checks), \
                patch.object(runtime, "gateway_reading", side_effect=flagged), \
                patch.object(runtime.subprocess, "run", side_effect=self.show), \
                patch.object(runtime.os.path, "samefile", side_effect=lambda *_: self.same_bun), \
                patch.object(runtime, "PROBE_TIMEOUT", 0.3), patch("sys.stderr", err):
            alongside = threading.Thread(target=during, daemon=True) if during else None
            if alongside:
                alongside.start()
            started = time.monotonic()
            ready = (runtime.restore_gateway_ready(self.generation, 1.5, settle=0.5) if restore
                     else runtime.wait_gateway_ready(self.generation, 1.5))
            if alongside:
                alongside.join(5)
        self.assertLess(time.monotonic() - started, 1.5 + 0.5 + 3 * 0.3 + 0.5, "the wait is bounded")
        return ready, err.getvalue()

    def warned(self):
        return True, runtime.STUCK_ENGINE_WARNING + "\n"

    def test_the_full_answer_needs_no_warning(self):
        self.serve(api="200")
        self.assertEqual(self.ready(), (True, ""))

    def test_a_running_gateway_without_the_fleet_s_state_passes_with_one_warning(self):
        self.serve()
        self.assertEqual(self.ready(), self.warned())

    def test_a_restore_asks_the_gateway_for_its_own_page(self):
        self.serve()
        self.assertEqual(self.ready(), self.warned())
        self.assertGreaterEqual(self.requests(b"GET / HTTP/1.1"), 2, "the counted readings and the final one")

    def test_stargate_s_503_for_too_many_waiting_requests_is_a_stuck_engine(self):
        self.serve(api="503")
        self.assertEqual(self.ready(), self.warned())

    def test_an_error_from_the_fleet_state_still_fails(self):
        for api in ("502", "500", "404", "close"):
            with self.subTest(api):
                self.serve(api=api)
                self.assertEqual(self.ready(), (False, ""))

    def test_an_early_error_then_only_timeouts_passes_counted_from_the_first_timeout(self):
        self.serve(api="502,hold")
        self.assertEqual(self.ready(), self.warned())

    def test_timeouts_then_errors_until_the_end_still_fail(self):
        self.serve(api="hold,502")
        self.assertEqual(self.ready(), (False, ""))

    def test_errors_that_begin_after_the_wait_are_seen_at_the_final_reading(self):
        for after in ("502", "close", "slow502"):  # slow502: after a short last attempt, within the probe timeout
            with self.subTest(after):
                self.flag.unlink(missing_ok=True)
                self.serve(after=after)
                self.assertEqual(self.ready(), (False, ""))

    def test_the_fleet_state_arriving_only_at_the_final_reading_passes_without_a_warning(self):
        self.serve(after="200")
        self.assertEqual(self.ready(), (True, ""))

    def test_a_socket_that_appears_near_the_end_of_the_wait_passes_with_the_warning(self):
        def late():
            time.sleep(1.2)
            self.serve()

        self.assertEqual(self.ready(during=late), self.warned())

    def test_another_process_on_the_socket_still_fails(self):
        self.serve()
        self.main_pid = os.getpid()  # The unit's main process is not the one listening.
        self.assertEqual(self.ready(), (False, ""))

    def test_no_socket_still_fails(self):
        self.main_pid = os.getpid()
        self.assertEqual(self.ready(), (False, ""))

    def test_another_generation_s_bun_still_fails(self):
        self.serve()
        self.same_bun = False
        self.assertEqual(self.ready(), (False, ""))

    def test_a_gateway_restarted_once_during_the_wait_is_counted_again_from_its_new_process(self):
        self.serve()

        def restart():
            time.sleep(0.8)
            self.restart()

        self.assertEqual(self.ready(during=restart), self.warned())

    def test_a_gateway_restarted_before_the_final_reading_still_fails(self):
        self.serve()
        self.assertEqual(self.ready(before_final=self.restart), (False, ""))

    def test_a_gateway_that_keeps_restarting_still_fails(self):
        self.serve()
        done = threading.Event()
        self.addCleanup(done.set)

        def restarts():
            while not done.wait(0.3):
                self.restart()

        alongside = threading.Thread(target=restarts, daemon=True)
        alongside.start()
        self.assertEqual(self.ready(), (False, ""))
        done.set()
        alongside.join(5)

    def test_the_same_stuck_answer_without_restore_still_fails_as_on_main(self):
        self.serve()
        self.assertEqual(self.ready(restore=False), (False, ""))
        asked = set((self.root / "requests").read_bytes().splitlines())
        self.assertEqual(asked, {b"GET /api/fleet HTTP/1.1"}, "never its own page")

    def test_a_gateway_that_stopped_answering_still_fails(self):
        # The kernel completes a connection from the listen backlog, and SO_PEERCRED names the listener, whether or
        # not the gateway still accepts or answers.
        for page, api in (("hold", "hold"), ("close", "close"), ("backlog", "hold"), ("500", "hold")):
            with self.subTest(page=page, api=api):
                self.serve(page, api)
                self.assertEqual(self.ready(), (False, ""))

    def test_a_gateway_that_answers_its_page_first_and_not_at_the_end_still_fails(self):
        server = self.serve("200,hold")
        self.assertEqual(self.ready(), (False, ""))
        self.assertEqual(self.main_pid, server.pid, "the same main process throughout")

    def test_a_gateway_stopped_after_its_first_good_reading_still_fails(self):
        server = self.serve()

        def stop_after_first_reading():
            # The second /api/fleet request comes only once the first reading, its page included, has ended.
            while self.requests(b"GET /api/fleet HTTP/1.1") < 2:
                time.sleep(0.01)
            os.kill(server.pid, signal.SIGSTOP)

        self.assertEqual(self.ready(during=stop_after_first_reading), (False, ""))
        self.assertEqual(self.requests(b"GET / HTTP/1.1"), 1, "one good reading before the stop")

    def test_only_restore_activation_takes_the_restore_readiness(self):
        parse = runtime.installer_actions()["activate-stargate"].parse_args
        self.assertFalse(parse(["/stage"]).restore)
        self.assertTrue(parse(["--restore", "/stage"]).restore)
        handoff = Mock(generation=self.generation)
        for restore in (False, True):
            with self.subTest(restore=restore), \
                    patch.object(runtime.PreparedInstall, "parse", return_value=handoff), \
                    patch.object(runtime, "applied_stargate", return_value=self.generation), \
                    patch.object(runtime.stargate_source_tools, "selected_checkout", return_value=self.generation), \
                    patch.object(runtime, "wait_gateway_ready", return_value=False) as plain, \
                    patch.object(runtime, "restore_gateway_ready", return_value=False) as restoring:
                with self.assertRaisesRegex(Invalid, "^The new Stargate gateway did not become ready. Previous"):
                    runtime.activate_prepared(Path("/stage"), *([True] if restore else []))
                self.assertEqual((plain.called, restoring.called), (not restore, restore))


REPOS = ("public", "second")
# What a timeout in alpha's public checkout leaves skipped in the next repository.
SKIPPED_NEXT = [("second", "out of time", "alpha"), ("second", "out of time", "alpha-1"),
                ("second", "out of time", "alpha-2")]


class RestoreTimeouts(unittest.TestCase):
    """A restore's Git steps for an officer's checkout or crew worktree have a time limit that stops their hooks:
    a hook that waits, or a Git that never answers, is that piece's problem, and the rest is still prepared. Real Git
    and real processes; runuser alone is left out, as the test account runs everything."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = root = Path(folder.name).resolve()
        self.home = root / "git-home"
        self.home.mkdir()
        env = {"HOME": str(self.home), "PATH": "/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM": "1"}
        self.env = env

        def run(*args, cwd=None):
            subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True, timeout=60)

        source = root / "source"
        run("init", "-q", "-b", "main", str(source))
        (source / "README").write_text("fixture\n")
        run("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "add", "README", cwd=source)
        run("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-q", "-m", "fixture",
            cwd=source)
        # Two repositories, so that an officer's time limit is seen to be spent once across them.
        for repo in REPOS:
            mirror = root / f"repositories/{repo}.git"
            run("clone", "-q", "--bare", str(source), str(mirror))
            run("clone", "-q", "--shared", str(mirror), str(root / f"references/rear/{repo}"))
            for officer in ("alpha", "beta"):
                checkout = root / f"agents/{officer}/workspace/{repo}"
                run("clone", "-q", "--shared", str(mirror), str(checkout))
                run("-C", str(checkout), "remote", "set-url", "origin", f"https://example.com/{repo}.git")
        self.pidfile = root / "hook.pid"

    def runner(self, slow=None):
        real = subprocess.run

        def run(argv, **kwargs):
            argv = [str(arg) for arg in argv]
            if argv[:2] in (["/usr/sbin/runuser", "-u"], ["runuser", "-u"]):
                argv = argv[4:]
            if slow and "/usr/bin/git" in argv and slow in argv:
                position = argv.index("/usr/bin/git")
                argv = [*argv[:position], "/bin/sh", "-c", f'echo $$ > {self.pidfile}; exec sleep 600']
            kwargs["env"] = {**(kwargs.get("env") or {}), **self.env}
            return real(argv, **kwargs)
        return run

    def prepare(self, slow=None):
        import workspaces
        people = [{"id": "rear", "role": "rear_admiral"},
                  {"id": "alpha", "role": "captain", "crew": [{"id": "alpha-1", "branch": "crew/alpha-1"},
                                                              {"id": "alpha-2", "branch": "crew/alpha-2"}]},
                  {"id": "beta", "role": "captain", "crew": [{"id": "beta-1", "branch": "crew/beta-1"}]}]
        homes = {person["id"]: self.root / "agents" / person["id"] for person in people}
        missing = []
        with patch.object(workspaces.subprocess, "run", side_effect=self.runner(slow)), \
                patch.object(workspaces, "RESTORE_WORKSPACE_SECONDS", 2):
            started = time.monotonic()
            workspaces.prepare_workspaces({repo: {"url": f"https://example.com/{repo}.git", "private": False}
                                           for repo in REPOS}, people, homes, self.root / "repositories", "repos",
                                          self.root / "references/rear", self.root / "lib/github_app.py",
                                          offline=missing)
        return missing, time.monotonic() - started

    def assert_stopped(self):
        pid = int(self.pidfile.read_text())
        for _ in range(50):
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return
            time.sleep(0.1)
        self.fail("the waiting process outlived its time limit")

    def worktree(self, officer, crew, repo="public"):
        return (self.root / f"agents/{officer}/worktrees/{crew}/{repo}/.git").exists()

    def prepared_elsewhere(self):
        """Another officer's crew is still prepared, in both repositories."""
        self.assertTrue(self.worktree("beta", "beta-1") and self.worktree("beta", "beta-1", "second"))

    def test_a_hook_that_waits_stops_at_its_limit_and_the_rest_is_prepared(self):
        hook = self.root / "agents/alpha/workspace/public/.git/hooks/post-checkout"
        hook.write_text(f"#!/bin/sh\necho $$ > {self.pidfile}\nexec sleep 600\n")
        hook.chmod(0o755)
        missing, took = self.prepare()
        # One timeout, then the rest of alpha's pieces are skipped, in this repository and the next.
        self.assertEqual(missing, [("public", "crew problem", "alpha-1"), ("public", "out of time", "alpha-2"),
                                   *SKIPPED_NEXT])
        self.assertLess(took, 60)
        self.assert_stopped()
        self.prepared_elsewhere()

    def test_a_git_that_never_answers_stops_at_its_limit_and_the_rest_is_prepared(self):
        missing, took = self.prepare(slow=str(self.root / "agents/alpha/workspace/public"))
        self.assertEqual(missing, [("public", "checkout problem", "alpha"), ("public", "crew blocked", "alpha-1"),
                                   ("public", "crew blocked", "alpha-2"), *SKIPPED_NEXT])
        self.assertLess(took, 60)
        self.assert_stopped()
        self.prepared_elsewhere()

    def test_a_fifo_at_git_head_stops_at_its_limit_and_the_rest_is_prepared(self):
        head = self.root / "agents/alpha/workspace/public/.git/HEAD"
        head.unlink()
        os.mkfifo(head, 0o600)  # Opening it waits for a writer for ever.
        missing, took = self.prepare()
        self.assertEqual(missing, [("public", "checkout problem", "alpha"), ("public", "crew blocked", "alpha-1"),
                                   ("public", "crew blocked", "alpha-2"), *SKIPPED_NEXT])
        self.assertLess(took, 60)
        self.prepared_elsewhere()

    def test_what_an_officer_s_checkout_prints_never_reaches_the_run(self):
        hook = self.root / "agents/alpha/workspace/public/.git/hooks/post-checkout"
        hook.write_text("#!/bin/sh\necho officer-controlled-text >&2\n")
        hook.chmod(0o755)
        with tempfile.TemporaryFile() as captured:
            saved = os.dup(2)
            os.dup2(captured.fileno(), 2)
            try:
                missing, _ = self.prepare()
            finally:
                os.dup2(saved, 2)
                os.close(saved)
            captured.seek(0)
            self.assertNotIn(b"officer-controlled-text", captured.read())
        self.assertEqual(missing, [])
        self.assertTrue(self.worktree("alpha", "alpha-1"))

    def test_a_trust_read_that_times_out_is_a_timeout_and_not_waited_for_twice(self):
        import workspaces
        calls = []

        def run(argv, **kwargs):
            calls.append(argv)
            return subprocess.CompletedProcess(argv, 124 if "--get-all" in argv else 0, stdout="", stderr="")
        with patch.object(workspaces.subprocess, "run", side_effect=run), workspaces.step_limit(5), \
                self.assertRaises(subprocess.CalledProcessError) as caught:
            workspaces.trust_reference("ss-rear", Path("/r"))
        self.assertTrue(workspaces.ran_out_of_time(caught.exception))
        self.assertEqual(len(calls), 1, "no --add after the timeout")
        calls.clear()
        with patch.object(workspaces.subprocess, "run", side_effect=lambda argv, **_: (
                calls.append(argv), subprocess.CompletedProcess(argv, 1, stdout="", stderr=""))[1]), \
                workspaces.step_limit(5):
            workspaces.trust_reference("ss-rear", Path("/r"))  # No value yet: added, as before.
        self.assertEqual(len(calls), 2)

    def test_the_workspace_limit_is_its_own(self):
        import workspaces
        self.assertEqual((workspaces.RESTORE_WORKSPACE_SECONDS, workspaces.RESTORE_STEP_SECONDS), (120, 300))

    def test_a_problem_that_is_not_a_timeout_skips_nothing_else(self):
        import workspaces
        self.assertTrue(workspaces.ran_out_of_time(subprocess.CalledProcessError(124, "git")))
        self.assertTrue(workspaces.ran_out_of_time(subprocess.CalledProcessError(137, "git")))
        self.assertFalse(workspaces.ran_out_of_time(subprocess.CalledProcessError(128, "git")))
        self.assertFalse(workspaces.ran_out_of_time(ValueError("origin")))
        hook = self.root / "agents/alpha/workspace/public/.git/hooks/post-checkout"
        hook.write_text("#!/bin/sh\nexit 1\n")  # Fails at once: the worktree is made, but the step fails.
        hook.chmod(0o755)
        missing, _ = self.prepare()
        self.assertEqual(missing, [("public", "crew problem", "alpha-1"), ("public", "crew problem", "alpha-2")])
        self.assertTrue(self.worktree("alpha", "alpha-1", "second"), "alpha's next repository is still prepared")

    def test_a_normal_run_has_no_limit(self):
        import workspaces
        self.assertEqual(workspaces.limited(["/usr/bin/git", "status"]), ["/usr/bin/git", "status"])
        with workspaces.step_limit(5):
            self.assertEqual(workspaces.limited(["git"])[:3], ["/usr/bin/timeout", "--kill-after=10s", "5s"])
        self.assertIsNone(workspaces._step_limit)


class LocalClonesOnly(unittest.TestCase):
    """In a restore, a clone's source is a mirror on disk or nothing, whatever an earlier check saw."""

    def run_restore(self, mirror_present):
        workspaces = __import__("workspaces")
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "references/public").mkdir(parents=True)
            mirror = root / "cache/public.git"
            dest = root / "alpha/workspace/public"
            seen = {mirror, dest}  # Checked present, then gone before the clone.
            missing = []
            with patch.object(workspaces, "present", side_effect=lambda path: path in seen or path.exists()), \
                    patch.object(workspaces, "as_user") as as_user, patch.object(workspaces, "check_origin"), \
                    patch.object(workspaces, "trust_reference"):
                workspaces.restore_workspace("public", "https://example.com/public.git",
                                             mirror if mirror_present else None,
                                             [{"id": "rear"}, {"id": "alpha", "crew": [{"id": "alpha-1",
                                                                                         "branch": "crew/a"}]}],
                                             {"alpha": root / "alpha"}, "repos", root / "references",
                                             root / "helper", False, missing)
            return missing, as_user.call_args_list

    def test_a_checkout_that_disappears_before_its_clone_is_reported_never_cloned_from_its_url(self):
        for mirror in (False, True):
            with self.subTest(mirror=mirror):
                missing, calls = self.run_restore(mirror)
                self.assertEqual(missing, [("public", "checkout", "alpha")])
                self.assertFalse([call for call in calls if "clone" in call.args], "no clone was attempted")

    def test_a_normal_clone_is_unchanged(self):
        workspaces = __import__("workspaces")
        with tempfile.TemporaryDirectory() as folder, patch.object(workspaces, "as_user") as as_user:
            workspaces.clone("u", "https://example.com/x.git", Path(folder) / "x")
        self.assertIn("https://example.com/x.git", as_user.call_args.args)


class RestoreRender(unittest.TestCase):
    """runtime.py's side: prepare and render take --restore, reservations and the report."""

    def test_render_and_prepare_take_the_restore_option(self):
        actions = runtime.installer_actions()
        self.assertTrue(actions["render"].parse_args(["--prepared-stage", "s", "--restore", "false"]).restore)
        self.assertFalse(actions["render"].parse_args(["--prepared-stage", "s", "false"]).restore)
        self.assertEqual(actions["prepare"].parse_args(["--restore", "/r", "--reapply", "--stage", "s", "c", "s",
                                                        "false"]).restore, Path("/r"))

    def test_render_passes_the_restore_on_to_the_workspaces(self):
        prepared = Mock(generation=Path("/generation"))
        for restore in (True, False):
            options = argparse.Namespace(prepared_stage=Path("/stage"), prune="false", restore=restore)
            with self.subTest(restore=restore), \
                    patch.object(runtime, "prepared_configuration", return_value=(prepared, {})), \
                    patch.object(runtime, "captain_roots", return_value={}), \
                    patch.object(runtime, "stargate_features"), patch.object(runtime, "render") as render:
                runtime.render_install(options)
            self.assertIs(render.call_args.kwargs["restore"], restore)

    def test_prepare_refuses_a_restore_without_the_reapply_access_list(self):
        for read_only, reapply in ((False, False), (True, False)):
            options = argparse.Namespace(read_only=read_only, reapply=reapply, restore=True)
            with self.subTest(read_only=read_only), self.assertRaisesRegex(runtime.Invalid, "--restore is only"):
                runtime.install_prepare(options)

    def collect(self, restore):
        cfg = {"irc": {"mode": "local"}, "members": []}
        options = argparse.Namespace(offline=False, restore=restore, audit_identity=None)
        host = Mock()
        out = StringIO()
        with patch.object(runtime, "unverified_repositories", return_value=["public"]), \
                patch.object(runtime, "unreadable_repositories", return_value=[]) as probe, \
                patch.object(runtime, "proxy_accounts", return_value={}), \
                patch.object(runtime, "unserved_models", return_value=[]), redirect_stdout(out):
            runtime.collect_install_inputs(cfg, options, None, host, preparing=True)
        return probe.called, out.getvalue()

    def test_a_restore_probes_no_repository_url(self):
        self.assertEqual(self.collect(True), (False, "A restore leaves public unchecked: it clones no repository "
                                                     "it has not got.\n"))
        self.assertEqual(self.collect(False), (True, ""))

    def test_a_restore_reserves_nothing_and_reports_a_repository_never_installed(self):
        cfg = {"repositories": {"public": {"url": "https://example.com/public.git", "private": False},
                                "new": {"url": "https://example.com/new.git", "private": False}},
               "members": [{"id": "rear"}]}
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(runtime, "STATE", Path(folder)), patch.object(runtime, "directory"), \
                patch.object(runtime, "check_repository_reservations", return_value={"public": cfg["repositories"]
                                                                                       ["public"]}), \
                patch.object(runtime, "write") as write, patch.object(runtime, "prepare_workspaces") as prepare:
            missing = []
            runtime.reconcile_workspaces(cfg, {}, provision=Mock(), offline=missing)
            write.assert_not_called()
            self.assertEqual(list(prepare.call_args.args[0]), ["public"])
            self.assertIs(prepare.call_args.kwargs["offline"], missing)
            self.assertEqual(missing, [("new", "repository", None)])
            runtime.reconcile_workspaces(cfg, {}, provision=Mock())
            write.assert_called_once()
            self.assertEqual(list(prepare.call_args.args[0]), ["public", "new"])
            self.assertNotIn("offline", prepare.call_args.kwargs)

    def test_the_report_names_each_officer_that_cannot_start(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "alpha/workspace").mkdir(parents=True)
            (root / "alpha/worktrees/alpha-1/public").mkdir(parents=True)
            cfg = {"repositories": {"public": {}, "private": {}},
                   "members": [{"id": "rear"}, {"id": "alpha", "crew": [{"id": "alpha-1"}]},
                               {"id": "beta", "crew": []}]}
            roots = {"alpha": {"path": root / "alpha/workspace"}, "beta": {"path": root / "beta/workspace/public"}}
            out = StringIO()
            with redirect_stdout(out):
                runtime.report_restore(cfg, roots, root / "references/rear/public",
                                       {"rear": root / "rear", "alpha": root / "alpha", "beta": root / "beta"},
                                       [("public", "reference", "rear"), ("private", "checkout", "alpha")])
        lines = out.getvalue().replace(str(root), "<root>").splitlines()
        self.assertEqual(lines, [
            "subspace-fleet: this restore refreshed no repository: what is on disk stays. The maintenance timer, "
            "where it is configured, later refreshes only the mirrors and reference checkouts.",
            "subspace-fleet: restore skipped public: the rear admiral's reference checkout is not on disk.",
            "subspace-fleet: restore skipped private: alpha's checkout is not on disk.",
            "subspace-fleet: restore: rear cannot start: its working directory <root>/references/rear/public is not "
            "on disk.",
            "subspace-fleet: restore: alpha's crew member alpha-1 cannot start in private: no worktree on disk.",
            "subspace-fleet: restore: beta cannot start: its working directory <root>/beta/workspace/public is not "
            "on disk.",
        ])


class AccessList(unittest.TestCase):
    """A restore passes --reapply to prepare and to publication (RestoreRun), so the Engineer's requesters are
    the people on both the current grant and the saved list, in either direction."""

    def test_only_people_on_both_lists_are_kept(self):
        current = {0: "root", 1701: "both", 1702: "current-only"}
        saved = frozenset({"both", "saved-only"})
        with passwd({"both": 1701, "current-only": 1702, "saved-only": 1703}):
            kept = admission.retained_requests(saved, current, people.Accounts())
        self.assertEqual(kept, {0: "root", 1701: "both"}, "dropped from the saved list, and never added from it")
        self.assertIs(admission.publication_plan(saved, True, present=True, guarded=False),
                      admission.Publication.Retain)
        self.assertIs(admission.publication_plan(saved, False, present=True, guarded=False),
                      admission.Publication.Fresh, "a normal upgrade resolves the saved list afresh")


if __name__ == "__main__":
    unittest.main()
