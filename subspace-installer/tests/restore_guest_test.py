"""Unit tests for restore_guest.py's own logic; the guest run itself needs root, systemd and a fleet."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path[:0] = [str(Path(__file__).resolve().parent), str(Path(__file__).resolve().parents[1] / "lib")]

import restore_guest  # noqa: E402


class Done:
    def __init__(self, stdout=""):
        self.returncode, self.stdout = 0, stdout


class RedactionTest(unittest.TestCase):
    def test_secrets_long_settings_and_tokens_are_redacted_but_plain_words_stay(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            (root / "fleet.json").write_text(json.dumps({"rearAdmiral": {"id": "vega", "name": "Vega Example"},
                                                         "harness": "opencode", "irc": {"channel": "#fleet-ops"}}))
            (root / "fleet.secrets.json").write_text(json.dumps({"token": "abc"}))
            (root / "fleet.secrets").mkdir()
            (root / "fleet.secrets/key.pem").write_text("-----BEGIN KEY-----\nAAAABBBBCCCCDDDD\n")
            values = restore_guest.secret_values(root / "fleet.json", [root / "fleet.secrets.json",
                                                                       root / "fleet.secrets", root / "absent.json"])
        text = ("vega on main: Vega Example joined #fleet-ops with opencode and abc\nAAAABBBBCCCCDDDD\n"
                "auth ghp_abcdef123 ok\n-----BEGIN KEY-----")
        self.assertEqual(restore_guest.redact(text, values).splitlines(),
                         ["vega on main: [redacted] joined [redacted] with opencode and [redacted]", "[redacted]",
                          "auth ghp_[redacted] ok", "[redacted]"])

    def test_an_unreadable_input_leaves_the_tail_out(self):
        with tempfile.TemporaryDirectory() as root:
            (Path(root) / "fleet.json").write_text("{not json")
            values = restore_guest.secret_values(Path(root) / "fleet.json", [])
        self.assertIsNone(restore_guest.redact("anything", values))
        evidence = restore_guest.Evidence(Path(tempfile.mkdtemp()), None)
        evidence.step("setup", {}, "a line")
        self.assertIn("left out", json.loads((evidence.directory / "restore-guest.json").read_text())
                      ["steps"]["setup"]["logTail"])


class ConfigTest(unittest.TestCase):
    def test_officers_repositories_and_toolchains_are_read_as_fleet_example_json_writes_them(self):
        cfg = json.loads((Path(__file__).resolve().parents[1] / "fleet.example.json").read_text())
        rear, captains = restore_guest.officers(cfg)
        self.assertEqual((rear, captains), (cfg["rearAdmiral"]["id"], [person["id"] for person in cfg["captains"]]))
        self.assertTrue(captains)
        self.assertTrue(restore_guest.prefix_pinned(cfg), "the example pins node 24")
        self.assertFalse(restore_guest.prefix_pinned({"toolchains": {"node": "24.11.1"}}))
        self.assertEqual(restore_guest.git_hosts(cfg), [])
        cfg["repositories"] = [{"id": "hello-world", "url": "https://github.com/example/hello-world.git"},
                               {"id": "tools", "url": "https://user@git.example.com:8443/team/tools.git"}]
        self.assertEqual(restore_guest.git_hosts(cfg), ["git.example.com", "github.com"])


class PutBackTest(unittest.TestCase):
    def test_the_original_comes_back_over_anything_the_run_made(self):
        with tempfile.TemporaryDirectory() as root:
            path, aside = Path(root) / "hello-world", Path(root) / "hello-world.restore-guest-aside"
            aside.mkdir()
            (aside / "mine").write_text("the officer's")
            self.assertEqual(restore_guest.put_back(path, aside), "put back")
            path.rename(aside)
            path.mkdir()
            (path / "clone").write_text("the run's")
            self.assertIn("made it again", restore_guest.put_back(path, aside))
            self.assertEqual((path / "mine").read_text(), "the officer's")
            kept = [entry.name for entry in Path(root).iterdir() if "recreated" in entry.name]
            self.assertEqual(len(kept), 1)
            self.assertTrue((Path(root) / kept[0] / "clone").exists())
            self.assertFalse(aside.exists())


class MissingCase(unittest.TestCase):
    def case(self, reclone, journal="vega ok", fail=None, form="missing_checkout", state="active"):
        """A missing case with the run, the network and systemd faked; reclone: the run makes the checkout again;
        fail: the run raises it."""
        root = Path(tempfile.mkdtemp())
        directory = root / "agents/vega/workspace/hello-world"
        (directory / ".git").mkdir(parents=True)
        (directory / "mine").write_text("the officer's")
        guest = object.__new__(restore_guest.Guest)
        guest.cfg, guest.captains, guest.versions = {"repositories": []}, ["vega"], {"A": ("# manifest\n", None)}
        guest.evidence = restore_guest.Evidence(root / "evidence", set())
        unit = "subspace-fleet-engine-vega.service"
        seen, calls = {}, []

        def run_version(name, *extra):
            if fail:
                raise fail
            if reclone:
                (directory / ".git").mkdir(parents=True)
            return {"run": {"exit": 0, "started": 0}, "after": {"version": "A", "filesMatch": True}}, journal

        def systemctl(*argv, **options):
            calls.append(argv)
            if argv[:2] == ("systemctl", "is-active"):
                return Done("active\n" if argv[2] == restore_guest.MIRRORS_TIMER else "inactive\n")
            return Done()

        def healthy(record, besides=()):
            calls.append(("health",))
            record["units"], record["notActive"] = {unit: state}, {}
            return True

        def why(name, since, secrets):
            seen["directoryWhenRead"] = directory.exists()
            return {"ActiveState": "active"}

        with patch.object(restore_guest, "working_directory", return_value=directory), \
                patch.object(guest, "at_b"), patch.object(guest, "run_version", run_version), \
                patch.object(guest, "healthy", healthy), patch.object(restore_guest, "why", why), \
                patch.object(restore_guest, "network"), patch.object(restore_guest, "restore_network"), \
                patch.object(restore_guest, "outbound", return_value={}), \
                patch.object(restore_guest, "restore_arguments", return_value=()), \
                patch.object(restore_guest, "units", return_value={unit: "active"}), \
                patch.object(restore_guest, "run", systemctl):
            try:
                record, _ = getattr(guest, form)()
            except type(fail) if fail else ():
                record = None
        seen["started"] = [index for index, argv in enumerate(calls)
                           if argv == ("systemctl", "start", restore_guest.MIRRORS_TIMER)]
        seen["calls"] = calls
        return record, directory, seen

class MissingCheckoutTest(MissingCase):
    def test_a_checkout_the_run_did_not_make_again_fails_the_case(self):
        record, directory, seen = self.case(reclone=False)
        self.assertEqual((record["result"], record["error"]), ("failed", "the checkout was not cloned again"))
        self.assertFalse(record["damagedOfficer"]["cloned"])
        self.assertFalse(seen["directoryWhenRead"], "read before the original was put back")
        self.assertEqual((directory / "mine").read_text(), "the officer's")

    def test_a_checkout_made_again_passes_and_the_original_comes_back(self):
        crew = "subspace-fleet: restore: vega's crew member lyra cannot start in hello-world: no worktree on disk."
        record, directory, seen = self.case(reclone=True, journal=f"vega ok\n{crew}")
        self.assertEqual(record["result"], "passed", "a crew member's missing worktree is no failure")
        self.assertEqual(record["damagedOfficer"]["crewReport"], [crew])
        self.assertEqual(seen["started"], [], "the mirrors timer is left alone here")
        self.assertTrue(record["damagedOfficer"]["cloned"])
        self.assertIn("made it again", record["putBack"][str(directory)])
        self.assertEqual((directory / "mine").read_text(), "the officer's")


class MissingDirectoryTest(MissingCase):
    LINE = "subspace-fleet: restore: vega cannot start: its working directory /x/hello-world is not on disk."

    def test_the_captain_is_named_only_by_the_restores_own_line(self):
        elsewhere = ("subspace-fleet: installing vega's checkout\nvega started\n"
                     "subspace-fleet: restore: vega's crew member lyra cannot start in hello-world: no worktree on disk.\n"
                     "subspace-fleet: restore: vegan cannot start: its working directory /y is not on disk.")
        self.assertIsNone(restore_guest.cannot_start(elsewhere, "vega"))
        self.assertEqual(restore_guest.cannot_start(f"{elsewhere}\n{self.LINE}", "vega"), self.LINE)
        record, _, _ = self.case(reclone=False, journal=elsewhere, form="missing_directory")
        self.assertEqual(record["result"], "failed")
        self.assertIsNone(record["damagedOfficer"]["report"])

    WARNING = "subspace-fleet: warning: vega's engine is not running; restore its working directory, then start it."

    def test_the_warning_after_the_services_start_is_required_and_only_that_line_counts(self):
        before = "subspace-fleet: warning: vega uses an old toolchain\n"
        others = ["subspace-fleet: warning: vegan is not running", "subspace-fleet: lyra is up"]
        self.assertIsNone(restore_guest.warned(f"{before}{self.LINE}\n" + "\n".join(others), "vega"))
        self.assertIsNone(restore_guest.warned(self.WARNING, "vega"), "no workspace report before it")
        self.assertEqual(restore_guest.warned(f"{before}{self.LINE}\n{others[0]}\n{self.WARNING}", "vega"), self.WARNING)
        record, _, _ = self.case(reclone=False, journal=f"{self.LINE}\n{self.WARNING}", form="missing_directory",
                                 state="activating")
        self.assertEqual((record["result"], record["damagedOfficer"]["warned"]), ("passed", self.WARNING))
        record, _, _ = self.case(reclone=False, journal=self.LINE, form="missing_directory", state="activating")
        self.assertEqual(record["result"], "failed")
        self.assertIn("did not warn", record["error"])
        self.assertIsNone(record["damagedOfficer"]["warned"])

    def test_the_mirrors_timer_is_paused_and_started_again_before_the_health_check_and_after_a_failure(self):
        record, _, seen = self.case(reclone=False, journal=self.LINE, form="missing_directory")
        self.assertEqual(record["damagedOfficer"]["report"], self.LINE)
        stop = seen["calls"].index(("systemctl", "stop", restore_guest.MIRRORS_TIMER))
        self.assertTrue(stop < seen["started"][0] < seen["calls"].index(("health",)))
        self.assertEqual(len(seen["started"]), 1, "started once, then left alone")
        _, _, failed = self.case(reclone=False, fail=RuntimeError("the run broke"), form="missing_directory")
        self.assertEqual(len(failed["started"]), 1)


class RealPayloadTest(unittest.TestCase):
    """This repository's own payload, packed by its pack-payload.sh, through the driver's real payload.py calls."""

    @classmethod
    def setUpClass(cls):
        # As the guest gets A: a git archive of a commit, unpacked with world-readable modes (the run steps).
        cls.root = Path(tempfile.mkdtemp())
        archive, old = cls.root / "a", os.umask(0o022)
        try:
            archive.mkdir()
            tar = subprocess.run(["git", "-C", str(Path(__file__).resolve().parents[2]), "-c", "tar.umask=0022",
                                  "archive", "HEAD"], capture_output=True, check=True).stdout
            subprocess.run(["tar", "-x", "--no-same-permissions", "-C", str(archive)], input=tar, check=True)
            cls.payload = restore_guest.pack(archive, cls.root / "pack-a")
            cls.b_tree, cls.b_sha = restore_guest.make_b(archive, cls.root)
            cls.b_payload = restore_guest.pack(cls.b_tree, cls.root / "pack-b")
        finally:
            os.umask(old)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.root)

    def test_the_manifest_and_the_installed_check_run_as_the_driver_runs_them(self):
        import installer_io
        import payload
        work, app = Path(tempfile.mkdtemp(dir=self.root)), Path(tempfile.mkdtemp(dir=self.root)) / "app"
        with patch.object(restore_guest, "APP", Path("/nonexistent-restore-guest-app")):
            manifest, (script, check) = restore_guest.manifest_of(self.payload, work)
        self.assertTrue(manifest.startswith("# installer-payload v1\n"))
        self.assertIn("  lib/payload.py\n", manifest)
        old = os.umask(0o022)
        try:
            for source, path, mode, present in payload.staged_rows(check):
                if path != "-" and present:
                    (app / path).parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(os.path.normpath(check / "payload/subspace-installer" / source), app / path)
                    (app / path).chmod(int(mode, 8))
            (app / "lib/installer-payload.sha256").write_text(manifest)
        finally:
            os.umask(old)
        with patch.object(restore_guest, "APP", app), patch.object(restore_guest, "SECRETS", set()):
            found = restore_guest.installed({"A": (manifest, (script, check))})
        # The real check ran (no import error); as a test it refuses the test's own unprotected folders.
        self.assertEqual(found["version"], "A")
        self.assertIn("Installer payload directory is not protected", found.get("verifyError", ""))
        with patch.object(installer_io, "ROOT_DIRECTORY", self.root), patch.object(installer_io, "ROOT_UID", os.getuid()):
            payload.verify_installed(check, app)  # The same check folder: every installed file matches.
            (app / "lib/payload.py").write_text("# changed\n")
            with self.assertRaisesRegex(ValueError, "differs from the candidate manifest: lib/payload.py"):
                payload.verify_installed(check, app)

    def test_b_is_a_commit_on_a_whose_payload_differs_in_one_installed_file(self):
        with patch.object(restore_guest, "APP", Path("/nonexistent-restore-guest-app")):
            a, _ = restore_guest.manifest_of(self.payload, Path(tempfile.mkdtemp(dir=self.root)))
            b, _ = restore_guest.manifest_of(self.b_payload, Path(tempfile.mkdtemp(dir=self.root)))
        differ = sorted(set(a.splitlines()) ^ set(b.splitlines()))
        self.assertEqual([line.split("  ", 1)[1] for line in differ], ["lib/payload_manifest.py"] * 2)
        source = json.loads((self.b_payload / "source.json").read_text())
        self.assertEqual((source["commit"], source["localChanges"]), (self.b_sha, False))


class OlderStargateTest(unittest.TestCase):
    OLD, NEW = "1" * 40, "2" * 40

    def test_a_gateways_build_and_start_come_from_its_real_process(self):
        with tempfile.TemporaryDirectory() as root:
            entry = f"{root}/src/stargate-{self.OLD}-{'3' * 64}-abc/src/main.ts"
            before = time.time()
            child = subprocess.Popen(["/bin/sh", "-c", "sleep 30", entry])
            try:
                shown = {"subspace-fleet-gateway.service": "active", "subspace-fleet-engine-vega.service": "active"}
                with patch.object(restore_guest, "APP", Path(root)), patch.object(restore_guest, "units", return_value=shown), \
                        patch.object(restore_guest, "run", return_value=Done(f"{child.pid}\n")):
                    found = restore_guest.running_builds()
            finally:
                child.kill()
                child.wait()
        self.assertEqual(list(found), ["subspace-fleet-gateway.service"])
        gateway = found["subspace-fleet-gateway.service"]
        self.assertEqual((gateway["pid"], gateway["build"]), (child.pid, f"stargate-{self.OLD}-{'3' * 64}-abc"))
        self.assertLess(abs(gateway["started"] - before), 2)

    def case(self, after, kept=True, restarted=True, form="older_stargate"):
        """older_stargate with the upgrades faked: after is the build each gateway runs once A is restored."""
        root = Path(tempfile.mkdtemp())
        old = {"repository": "https://github.com/example/stargate.git", "commit": self.OLD,
               "directory": f"stargate-{self.OLD}-x", "receipt": "4" * 64}
        if kept:
            (root / "src" / old["directory"]).mkdir(parents=True)
        guest = object.__new__(restore_guest.Guest)
        guest.cfg, guest.stargate_new, guest.work = {"stargate": {"ref": self.OLD}}, self.NEW, root
        guest.versions, guest.evidence = {"A": ("# manifest\n", None)}, restore_guest.Evidence(root / "evidence", set())
        builds = iter([{"g": {"build": old["directory"], "started": 1}}, {"g": {"build": f"stargate-{self.NEW}-y", "started": 2}},
                       {"g": {"build": after, "started": time.time() + (5 if restarted else -100)}}])
        written = {}

        def run_version(name, config=None):
            written["config"] = json.loads(Path(config).read_text())
            return {"run": {"exit": 0, "started": 0}}, ""

        def restore_case(mode, at_b, build):
            written["build"], written["restoreMode"] = build, mode
            return {"result": "passed"}, "restored"

        with patch.object(restore_guest, "installed", return_value={"version": "A"}), \
                patch.object(restore_guest, "current_build", return_value=old), \
                patch.object(restore_guest, "running_builds", lambda: next(builds)), \
                patch.object(restore_guest, "generations", return_value={old["directory"]}), \
                patch.object(restore_guest, "network", lambda mode, *_: written.setdefault("networks", []).append(mode)), \
                patch.object(restore_guest, "restore_network"), \
                patch.object(restore_guest, "age_mise_lists", side_effect=AssertionError("mise lists aged")), \
                patch.object(restore_guest, "APP", root), patch.object(guest, "run_version", run_version), \
                patch.object(guest, "restore_case", restore_case):
            record, _ = getattr(guest, form)()
        return record, written, old

    def test_it_passes_only_on_s_olds_build_restarted_after_the_restore(self):
        record, written, old = self.case(after=f"stargate-{self.OLD}-x")
        self.assertEqual(record["result"], "passed")
        self.assertEqual(written["config"], {"stargate": {"ref": self.NEW}}, "B's private copy differs only in ref")
        self.assertEqual(written["build"], old, "the restore names the build captured before B")
        self.assertTrue(record["stargate"]["oldBuildKeptOnB"])
        self.assertEqual(self.case(after=f"stargate-{self.NEW}-y")[0]["result"], "failed")
        self.assertIn("started after the restore", self.case(after=f"stargate-{self.OLD}-x", restarted=False)[0]["error"])

    def test_the_offline_form_drops_traffic_for_the_restore_only_and_leaves_mises_lists_alone(self):
        record, written, old = self.case(after=f"stargate-{self.OLD}-x", form="older_stargate_offline")
        self.assertEqual(record["result"], "passed")
        self.assertEqual((written["networks"], written["restoreMode"]), (["count"], "drop"),
                         "the upgrade to B counts and allows; the restore drops")
        self.assertEqual(self.case(after=f"stargate-{self.OLD}-x")[1]["restoreMode"], "count")

    def test_an_upgrade_that_removed_s_olds_build_is_reported_as_such(self):
        record, _, _ = self.case(after=f"stargate-{self.OLD}-x", kept=False)
        self.assertEqual((record["result"], record["error"]), ("failed", "the upgrade to B removed S_old's saved build"))

    def test_stargate_new_goes_with_the_case_and_is_a_full_sha(self):
        for argv in (["--cases", "older-stargate"], ["--cases", "older-stargate-offline"], ["--stargate-new", self.NEW],
                     ["--cases", "older-stargate", "--stargate-new", "abc"]):
            with self.assertRaises(SystemExit) as raised:
                restore_guest.main(["--yes", "--installer", "/x", "--installer-sha", self.OLD, *argv])
            self.assertIn("--stargate-new FULL_SHA", str(raised.exception))


class MiseListsTest(unittest.TestCase):
    def test_every_cached_file_is_made_two_days_old_with_its_contents_kept(self):
        with tempfile.TemporaryDirectory() as root:
            root, now = Path(root), 1_800_000_000
            lists = root / "root-cache/node"
            lists.mkdir(parents=True)
            (lists / "remote_versions.msgpack.z").write_bytes(b"versions")
            (root / "root-cache/other").write_text("x")
            os.utime(lists / "remote_versions.msgpack.z", (now - 3060, now - 3060))
            os.utime(root / "root-cache/other", (now - 7200, now - 7200))
            found = restore_guest.age_mise_lists([root / "root-cache", root / "absent"], now=now)
            self.assertEqual(found, {"miseLists": {"aged": {str(root / "root-cache"): 2}, "files": 2, "ageDays": 2,
                                                   "newestAgeSecondsBefore": 3060}})
            for file in (lists / "remote_versions.msgpack.z", root / "root-cache/other"):
                self.assertEqual(file.stat().st_mtime, now - 2 * 86400)
            self.assertEqual((lists / "remote_versions.msgpack.z").read_bytes(), b"versions")
            self.assertEqual(restore_guest.age_mise_lists([root / "absent"]), {"miseLists": "no mise cache: nothing to age"})

    def test_the_caches_are_roots_and_each_officers_own(self):
        cfg = json.loads((Path(__file__).resolve().parents[1] / "fleet.example.json").read_text())
        found = restore_guest.mise_caches(cfg)
        self.assertEqual(found[0], Path("/root/.cache/mise"))
        self.assertEqual(found[1:], [restore_guest.STATE / "agents" / person["id"] / ".cache/mise"
                                     for person in [cfg["rearAdmiral"], *cfg["captains"]]])

    def test_a_restore_stopped_at_mise_offline_ends_as_that_open_item(self):
        guest = object.__new__(restore_guest.Guest)
        guest.cfg, guest.versions = {"rearAdmiral": {"id": "vega"}}, {"A": ("# manifest\n", None)}
        guest.evidence = restore_guest.Evidence(Path(tempfile.mkdtemp()), set())
        journal = "subspace-fleet: installing toolchains\nmise ERROR failed to fetch remote versions for node: timed out"
        modes = []

        def healthy(record, besides=()):
            return True

        with patch.object(guest, "at_b"), patch.object(guest, "healthy", healthy), \
                patch.object(guest, "run_version", return_value=({"run": {"exit": 1, "started": 0}, "after": {}}, journal)), \
                patch.object(restore_guest, "network", lambda mode, addresses=(): modes.append(mode)), \
                patch.object(restore_guest, "restore_network"), patch.object(restore_guest, "outbound", return_value={}), \
                patch.object(restore_guest, "restore_arguments", return_value=()), \
                patch.object(restore_guest, "mise_caches", return_value=[]):
            record, _ = guest.offline()
        self.assertEqual((record["result"], record["openItem"]), ("open item", "mise with a version prefix"))
        self.assertEqual(record["damage"], {"miseLists": "no mise cache: nothing to age"})
        self.assertEqual(modes, ["drop"])


class SettleTest(unittest.TestCase):
    def poll(self, states, probes, expected=None):
        now, slept = [0.0], []

        def sleep(seconds):
            slept.append(seconds)
            now[0] += seconds

        states, probes = iter(states), iter(probes)
        with patch.object(restore_guest, "SETTLE_SECONDS", 30):
            return restore_guest.settle(expected, read=lambda: next(states), probe=lambda: next(probes),
                                        clock=lambda: now[0], sleep=sleep), slept

    def test_it_waits_for_a_starting_unit_and_the_probes(self):
        up = {"gateway": True, "api": True, "irc": None, "officer": False}
        (units, found, down, seconds), _ = self.poll(
            [{"a.service": "activating"}, {"a.service": "active"}, {"a.service": "active"}],
            [up, {**up, "gateway": False}, up], expected=["a.service"])
        self.assertEqual((units, found, down, seconds), ({"a.service": "active"}, up, [], 10.0))

    def test_a_baseline_waits_until_nothing_is_starting_and_gives_up_after_its_time(self):
        (units, _, down, seconds), _ = self.poll([{"a.service": "activating"}] * 8, [None] * 8)
        self.assertEqual((down, seconds), (["a.service"], 30.0))


class VerdictTest(unittest.TestCase):
    def outcome(self, code, version="A", files=True):
        return {"run": {"exit": code}, "after": {"version": version, "filesMatch": files}}

    def test_finished_means_exit_zero_a_whole_and_the_fleet_up(self):
        self.assertEqual(restore_guest.verdict(self.outcome(0), "", True), ("passed", None))
        self.assertEqual(restore_guest.verdict(self.outcome(0, files=False), "", True), ("failed", None))
        self.assertEqual(restore_guest.verdict(self.outcome(0, "B"), "", True), ("failed", None))
        self.assertEqual(restore_guest.verdict(self.outcome(0), "", False), ("failed", None))
        finished_but_down = "subspace-fleet: mise install node@24 failed"
        self.assertEqual(restore_guest.verdict(self.outcome(0), finished_but_down, False), ("failed", None))

    def test_a_stop_at_a_known_open_item_is_named_and_still_not_a_pass(self):
        journal = "rendering\nmise install node@24: error: could not reach the registry\n"
        self.assertEqual(restore_guest.verdict(self.outcome(1), "docker compose up ok\nsubspace-fleet: x failed", True),
                         ("failed", None))
        self.assertEqual(restore_guest.verdict(self.outcome(1), journal, True),
                         ("open item", "mise with a version prefix"))
        self.assertEqual(restore_guest.verdict(self.outcome(1), "git fetch timed out", True), ("failed", None))


class RestoreFileTest(unittest.TestCase):
    def test_the_file_names_this_manifest_and_the_build_the_gateway_runs(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            build = root / "app/src" / ("stargate-" + "1" * 40 + "-" + "2" * 64 + "-abc")
            (build / ".git").mkdir(parents=True)
            (build / ".git/subspace-source").write_text("https://github.com/example/stargate.git\n" + "1" * 40 + "\nv1\n")
            (build / ".git/subspace-build.json").write_text("{}")
            (root / "etc").mkdir()
            (root / "etc/gateway.json").write_text(json.dumps({"entrypoint": str(build / "src/main.ts")}))
            with patch.object(restore_guest, "APP", root / "app"), patch.object(restore_guest, "ETC", root / "etc"), \
                    patch.object(restore_guest, "RESTORE_FILE", root / "run/restore.json"):
                self.assertEqual(restore_guest.restore_arguments("# manifest\n"), ("--restore", str(root / "run/restore.json")))
            record = json.loads((root / "run/restore.json").read_text())
            mode = (root / "run/restore.json").stat().st_mode & 0o777
        self.assertEqual(mode, 0o600)
        self.assertEqual(record, {"version": 1, "manifest": hashlib.sha256(b"# manifest\n").hexdigest(),
                                  "stargate": {"repository": "https://github.com/example/stargate.git",
                                               "commit": "1" * 40, "directory": build.name,
                                               "receipt": hashlib.sha256(b"{}").hexdigest()}})


class NetworkTest(unittest.TestCase):
    def test_only_traffic_leaving_by_a_default_route_is_counted_or_dropped_from_the_vm_and_its_containers(self):
        script = restore_guest.ruleset("drop", ["eth0", "wlan0"])
        lines = [line.strip() for line in script.splitlines()]
        for chain in ("output", "forward"):
            self.assertIn(f"type filter hook {chain} priority -10; policy accept;", lines)
        rules = [line for line in lines if line.startswith("oifname")]
        self.assertTrue(all(line.startswith(('oifname "eth0" ', 'oifname "wlan0" ')) for line in rules))
        self.assertEqual(rules.count('oifname "eth0" ct state established,related accept'), 2)
        self.assertEqual(rules.count('oifname "eth0" ct state new counter name conns log prefix '
                                     f'"{restore_guest.TABLE} new " drop'), 2)
        self.assertNotIn("docker0", script)

    def test_counting_allows_and_a_git_host_drop_drops_only_its_addresses(self):
        self.assertTrue(all(line.endswith(" accept") for line in restore_guest.ruleset("count", ["eth0"]).splitlines()
                            if "ct state new" in line))
        script = restore_guest.ruleset("git", ["eth0"], ("192.0.2.10", "2001:db8::1"))
        self.assertIn('oifname "eth0" ip daddr 192.0.2.10 counter name blocked', script)
        self.assertIn('oifname "eth0" ip6 daddr 2001:db8::1 counter name blocked', script)
        self.assertTrue(all(line.endswith(" accept") for line in script.splitlines() if "ct state new" in line))

    def test_the_uplinks_come_from_the_default_routes_and_the_undo_timer_comes_first(self):
        routes = {"-4": '[{"dst":"default","dev":"eth0"}]', "-6": '[{"dst":"default","dev":"eth1"},{"dev":"x;y"}]'}
        calls = []

        def fake(*argv, **options):
            calls.append(argv)
            return Done(routes.get(argv[2], "") if argv[:2] == ("ip", "-j") else "")

        with patch.object(restore_guest, "run", fake):
            self.assertEqual(restore_guest.uplinks(), ["eth0", "eth1"])
            restore_guest.network("drop")
        order = [argv[0] for argv in calls]
        self.assertLess(order.index("systemd-run"), max(i for i, argv in enumerate(calls) if argv[:2] == ("/usr/sbin/nft", "-f")))
        timer = next(argv for argv in calls if argv[0] == "systemd-run")
        self.assertIn(f"--on-active={restore_guest.UNDO_MINUTES}min", timer)
        self.assertEqual(timer[-4:], ("delete", "table", "inet", restore_guest.TABLE))


class RefusalTest(unittest.TestCase):
    def test_it_refuses_without_yes(self):
        with self.assertRaises(SystemExit) as raised:
            restore_guest.main(["--installer", "/nonexistent", "--installer-sha", "0" * 40])
        self.assertIn("without --yes", str(raised.exception))

    def test_it_refuses_a_short_sha_and_an_archive_for_another_commit(self):
        with tempfile.TemporaryDirectory() as root, \
                patch("engineer_acceptance_update.require_disposable"), \
                patch("engineer_check_group_guest.require_archive"), \
                patch.object(restore_guest.os, "access", return_value=True), \
                patch.object(restore_guest, "INPUTS", Path(root)), patch.object(restore_guest, "APP", Path(root)), \
                patch.object(restore_guest, "BOOTSTRAP", Path(root)):
            (Path(root) / "fleet.json").write_text("{}")
            (Path(root) / "lib").mkdir()
            (Path(root) / "lib/installer-payload.sha256").write_text("")
            with self.assertRaisesRegex(RuntimeError, "full commit SHA"):
                restore_guest.require_ready(Path(root), "abc", Path(root))
            (Path(root) / "SOURCE_COMMIT").write_text("1" * 40 + "\n")
            with self.assertRaisesRegex(RuntimeError, "not " + "2" * 40):
                restore_guest.require_ready(Path(root), "2" * 40, Path(root))


if __name__ == "__main__":
    unittest.main()
