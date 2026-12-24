"""install.sh upgrade --restore FILE: the refusals, the restore file, the run without a repository refresh, the
Engineer's access list and the registration that may fail. The runs go through install_trace's sandbox."""

import argparse
from contextlib import redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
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


class RestoreRun(unittest.TestCase):
    """A restore run against the same fixture as a normal upgrade: the same calls, but for the restore's own."""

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
                call = [*call[:5], "--reapply", "--restore", *call[5:]]
            elif call[1:3] in (["<root>/opt/lib/runtime.py", "render"], ["<root>/opt/lib/runtime.py", "commission"]):
                call = [*call[:5], "--restore", *call[5:]]
            elif call[2:4] == ["<root>/opt/lib/engineer_admission.py", "publish"]:
                call = [*call, "--reapply"]
            expected.append(call)
        first = ["python3", "-B", "<root>/installer/lib/install_restore.py", "check", "<root>/restore/restore.json"]
        second = ["python3", "-B", "<scratch>/payload/subspace-installer/lib/install_restore.py", "check",
                  "<root>/restore/restore.json", "--manifest", "<scratch>/installer-payload.sha256"]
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
                                    ("public", "crew blocked", "alpha-2"), ("private", "reference problem", "rear")])
        self.assertEqual(out.getvalue().splitlines()[1:], [
            "subspace-fleet: restore left public: alpha's checkout has a problem and is left as it is.",
            "subspace-fleet: restore left public: crew member alpha-1's worktree has a problem and is left as it is.",
            "subspace-fleet: restore skipped public: crew member alpha-2's worktree, as its officer's checkout has a "
            "problem.",
            "subspace-fleet: restore left private: the rear admiral's reference checkout has a problem and is left as "
            "it is.",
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
        for report in (True, False):
            with self.subTest(report=report), patch.object(runtime, "reconcile_workspaces") as reconcile, \
                    patch.object(runtime, "report_restore") as reported:
                runtime.restore_workspaces({}, {}, None, {}, Path("/"), report=report)
            self.assertEqual(reconcile.call_args.kwargs["offline"], [], "offline: no repository URL is read")
            self.assertIs(reported.called, report)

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


class RestoreRender(unittest.TestCase):
    """runtime.py's side: prepare and render take --restore, reservations and the report."""

    def test_render_and_prepare_take_the_restore_option(self):
        actions = runtime.installer_actions()
        self.assertTrue(actions["render"].parse_args(["--prepared-stage", "s", "--restore", "false"]).restore)
        self.assertFalse(actions["render"].parse_args(["--prepared-stage", "s", "false"]).restore)
        self.assertTrue(actions["prepare"].parse_args(["--restore", "--reapply", "--stage", "s", "c", "s",
                                                       "false"]).restore)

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
            "subspace-fleet: this restore refreshed no repository: what is on disk stays, and the maintenance timer "
            "refreshes the repositories later.",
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
