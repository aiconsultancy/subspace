#!/usr/bin/env python3
"""The private upstream handoff rehearsal over file:// fixture mirrors, with the checks run locally: the real run
needs a disposable guest with the Engineer's check group and supervisor."""

from contextlib import nullcontext, redirect_stderr, redirect_stdout
from io import StringIO
import json
import os
import stat
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import engineer_rehearse_handoff as handoff  # noqa: E402
from engineer_inventory_fixture import url  # noqa: E402
from engineer_model import UPDATE_SCRATCH  # noqa: E402
from engineer_scratch import Scratch  # noqa: E402
from engineer_source_cache import SourceCache  # noqa: E402
from engineer_update_fixture import UpdateFixture, run_check_locally  # noqa: E402


class HandoffTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.fx = UpdateFixture(self.root / "repos")
        self.candidate = self.fx.release("1.1.0", stargate=("v0.2.0", self.fx.st2))
        area = self.root / "scratch"
        area.mkdir(mode=0o700)
        self.scratch = Scratch(area, area.stat().st_dev, Path.stat)
        self.args = SimpleNamespace(
            yes=True, subspace_repo=url(self.fx.subspace_oss), stargate_repo=url(self.fx.stargate_oss),
            installed=(self.fx.base, self.fx.st1), candidate=(self.candidate, self.fx.st2), stargate_release="v0.1.0",
            synthetic_release_tag="subspace-desktop-v1.1.0", scratch=UPDATE_SCRATCH,
            marker=self.root / "marker", lock=self.root / "lock", out=self.root / "evidence", state=self.root / "state")
        self.enterContext(patch("engineer_integrate.installer_checks", return_value=()))
        self.enterContext(patch.multiple("engineer_rehearse_update", STATE_ROOT=str(self.root),
                                         STATE_OWNER=os.getuid()))

    @staticmethod
    def owner(uid=None):
        return SimpleNamespace(name="tester", uid=os.getuid() if uid is None else uid, groups=os.getgroups())

    def test_a_mirror_the_engineer_does_not_own_is_refused_before_anything_changes(self):
        for owner, repo, expect in ((self.owner(os.getuid() + 1), None, "must be a directory owned by "
                                     f"tester (uid {os.getuid() + 1}), not uid {os.getuid()}"),
                                    (self.owner(), "https://example.com/subspace.git", "must be a file:// mirror"),
                                    (self.owner(), url(self.root / "missing"), "is missing")):
            with self.subTest(repo=repo or "owned by another"), \
                    patch("engineer_acceptance_update.require_disposable") as disposable, \
                    self.assertRaises(SystemExit) as refused:
                args = SimpleNamespace(**{**vars(self.args), **({"subspace_repo": repo} if repo else {})})
                handoff.rehearse(args, run=None, clock=lambda: 0, prepare=self.prepare, owner=lambda: owner)
            self.assertIn(expect, str(refused.exception))
            self.assertIn("--subspace-repo", str(refused.exception))
            self.assertNotIn(args.subspace_repo, str(refused.exception))
            self.assertNotIn(str(self.root), str(refused.exception))
            self.assertIn("not under /root", str(refused.exception))
            self.assertEqual(disposable.call_count, 0)
            self.assertFalse(self.args.state.exists() or self.args.out.exists())

    def prepare(self, _args, _state):
        def verify(_path, _state_dir):
            return self.scratch

        verify.scratch = self.scratch
        return {"cache_for": lambda root, launch: SourceCache(root, launch, schemes=("https", "file"), temporary=True),
                "check_runner": lambda spec, worktree, *, private_copy: run_check_locally(spec, worktree),
                "check_group": os.getgid(), "verify_scratch": verify, "clock": lambda: 1_000_000, "engineer": None}

    def test_the_candidate_is_handed_to_the_private_fork_and_merged_there(self):
        state = self.root / "state"
        state.mkdir()
        evidence = handoff.handoff(self.args, state, **self.prepare(self.args, state))
        integrate = handoff.integrate_step(evidence)
        self.assertEqual(integrate["state"], "done", json.dumps(evidence, indent=1)[-3000:])
        [pull] = evidence["pulls"]
        self.assertTrue(pull["head"].startswith("engineer/upstream-subspace-"))
        self.assertEqual((pull["state"], evidence["reviews"][0]["ci"]), ("merged", "success"))
        merged = handoff.git("rev-parse", "main", cwd=state / "private-fork.git")
        self.assertEqual(merged, pull["merge_commit_sha"])
        self.assertNotEqual(merged, evidence["fork"]["head"])
        # The fork's main now contains both the private change and the candidate release.
        for ancestor in (evidence["fork"]["head"], self.candidate):
            handoff.git("merge-base", "--is-ancestor", ancestor, merged, cwd=state / "private-fork.git")
        self.assertTrue(evidence["resolutions"][-1]["matches"])
        self.assertIn("forge (pull request lifecycle)", evidence["rehearsal"]["standIns"])

    def test_root_hands_over_an_empty_state_and_the_child_makes_the_fork_after_the_switch(self):
        state, became, forked = self.root / "state", self.root / "became", self.root / "forked"
        state.mkdir()
        make_fork = handoff.make_fork

        def recording(*args):
            forked.write_text(f"{os.getpid()} {became.exists()}")
            return make_fork(*args)

        class Engineer:
            name, owned = "ss-fleet-engineer", []

            def own(self, path):
                self.owned.append((path, (path / "private-fork.git").is_dir(), (path / "forge").is_dir()))

            def become(self):
                became.write_text(f"{os.getpid()} {os.umask(0o077):o}")

        engineer = Engineer()
        with patch.object(handoff, "make_fork", recording):
            evidence = handoff.handoff(self.args, state, **{**self.prepare(self.args, state), "engineer": engineer})
        self.assertEqual(handoff.integrate_step(evidence)["state"], "done")
        self.assertEqual(engineer.owned, [(state, False, False)])  # root hands over an empty state: no Git as root
        pid, umask = became.read_text().split()
        self.assertNotEqual(int(pid), os.getpid())
        self.assertEqual(forked.read_text(), f"{pid} True")  # the fork is made in the child, after it became
        self.assertEqual(umask, "77")
        self.assertEqual((state / "engineer.sqlite3").stat().st_mode & 0o077, 0)
        self.assertFalse(any(self.scratch.path.iterdir()))  # the cache was a temporary directory in the scratch

    def test_a_failing_child_is_reported(self):
        with self.assertRaisesRegex(RuntimeError, "ZeroDivisionError"), redirect_stderr(StringIO()) as errors:
            handoff.as_engineer(None, self.root, lambda: 1 / 0)
        self.assertEqual(errors.getvalue(), "")
        self.assertEqual(handoff.as_engineer(None, self.root, lambda: {"ok": os.getcwd()}), {"ok": str(self.root)})

    def test_the_child_holds_no_inherited_descriptor(self):
        held = os.open(self.root / "held", os.O_WRONLY | os.O_CREAT, 0o600)
        self.addCleanup(os.close, held)

        def work():
            try:
                os.fstat(held)
            except OSError:
                return {"open": sorted(int(fd) for fd in os.listdir("/proc/self/fd"))}
            return {"open": "inherited"}

        found = handoff.as_engineer(None, self.root, work)["open"]
        self.assertNotEqual(found, "inherited")
        # 0, 1, 2, the result file and the listing's own descriptor (which may reuse held's number), nothing else.
        self.assertEqual((found[:3], len(found)), ([0, 1, 2], 5), found)

    def test_an_interrupted_parent_kills_and_reaps_the_child_before_it_returns(self):
        import signal
        import subprocess
        import time

        pids = self.root / "pids"

        def work():
            sleeper = subprocess.Popen(["sleep", "60"])
            pids.write_text(f"{os.getpid()} {sleeper.pid}")
            time.sleep(60)

        def interrupt(*_):
            raise KeyboardInterrupt

        previous = signal.signal(signal.SIGALRM, interrupt)
        self.addCleanup(signal.signal, signal.SIGALRM, previous)
        signal.setitimer(signal.ITIMER_REAL, 2.0)  # once the child has written its pids
        started = time.monotonic()
        with self.assertRaises(KeyboardInterrupt):
            handoff.as_engineer(None, self.root, work)
        self.assertLess(time.monotonic() - started, 30)
        child, grandchild = map(int, pids.read_text().split())
        with self.assertRaises(ChildProcessError):  # already reaped: nothing is left to wait for
            os.waitpid(child, os.WNOHANG)
        for _ in range(100):  # its group went too; init reaps the orphaned sleeper
            try:
                os.kill(grandchild, 0)
            except ProcessLookupError:
                break
            time.sleep(0.05)
        else:
            self.fail("the child's process group outlived the interrupt")

    def test_the_engineer_has_exactly_the_units_groups(self):
        with patch("pwd.getpwnam", return_value=SimpleNamespace(pw_uid=990, pw_gid=990)), \
                patch("grp.getgrnam", return_value=SimpleNamespace(gr_gid=991)), \
                patch("os.getgrouplist", return_value=[990, 4]) as grouplist:
            engineer = handoff.Engineer()
        grouplist.assert_called_once_with("ss-fleet-engineer", 990)
        self.assertEqual((engineer.uid, engineer.gid, engineer.groups), (990, 990, [4, 990, 991]))

    def test_without_a_sudo_rule_the_engineer_is_refused(self):
        calls = []
        with self.assertRaisesRegex(RuntimeError, "no usable sudo rule.*sudoers rule.*not under /root"):
            handoff.require_sudo("ss-fleet-engineer", run=lambda argv: calls.append(argv) or 1)
        self.assertEqual(calls, [["/usr/bin/sudo", "-n", "-l"]])
        handoff.require_sudo("ss-fleet-engineer", run=lambda argv: 0)

    def test_a_new_state_parent_is_made_traversable_and_the_state_is_fresh_inside_it(self):
        parent = self.root / "new" / "rehearsal"
        state = handoff.fresh_state(parent, self.owner())
        self.assertEqual(stat.S_IMODE(parent.stat().st_mode), 0o711)
        self.assertEqual((state.name, stat.S_IMODE(state.parent.stat().st_mode), state.parent.parent), ("state", 0o711, parent))
        self.assertEqual((stat.S_IMODE(state.stat().st_mode), list(state.iterdir())), (0o700, []))
        self.assertNotEqual(handoff.fresh_state(parent, self.owner()).parent, state.parent)

    def test_an_existing_state_the_engineer_cannot_traverse_is_refused_unchanged(self):
        from engineer_evidence import Failure

        parent = self.root / "existing"
        parent.mkdir(mode=0o700)
        os.chmod(parent, 0o700)
        stranger = SimpleNamespace(name="ss-fleet-engineer", uid=os.getuid() + 1, groups=[])
        reaches = handoff.reaches  # the test's own ancestors are judged as the tester's, the parent as a stranger's
        self.enterContext(patch.object(handoff, "reaches", side_effect=lambda who, part: reaches(
            who if part == parent else self.owner(), part)))
        with self.assertRaisesRegex(Failure, f"ss-fleet-engineer cannot traverse {parent}, and the rehearsal does not"):
            handoff.fresh_state(parent, stranger)
        self.assertEqual((stat.S_IMODE(parent.stat().st_mode), list(parent.iterdir())), (0o700, []))
        os.chmod(parent, 0o701)  # the caller's choice: then it is used as it is
        self.assertEqual(handoff.fresh_state(parent, stranger).parent.parent, parent)
        self.assertEqual(stat.S_IMODE(parent.stat().st_mode), 0o701)

    def test_an_untrusted_archive_is_refused_before_any_sibling_is_imported(self):
        archive, marker = self.root / "archive", self.root / "imported"
        archive.mkdir()
        for name in ("engineer_rehearse_update.py", "engineer_prepare_update.py"):
            (archive / name).write_text(f"open({str(marker)!r}, 'w').close()\n")
        with patch.dict(sys.modules), self.assertRaises(SystemExit) as refused:
            for name in ("engineer_rehearse_update", "engineer_prepare_update"):
                sys.modules.pop(name, None)
            handoff.guard(str(archive / "engineer_rehearse_handoff.py"))
        self.assertIn("not a root-owned file or directory", str(refused.exception))
        self.assertFalse(marker.exists())

    def test_credential_bearing_inputs_are_refused_before_any_evidence(self):
        secret = "glpat-" + "y" * 20
        for field, value in (("subspace_repo", f"file://user:{secret}@localhost/srv/subspace.git"),
                             ("stargate_repo", f"file:///srv/stargate.git#{secret}")):
            args = SimpleNamespace(**{**vars(self.args), field: value})
            with self.subTest(field=field), patch("engineer_acceptance_update.require_disposable") as disposable, \
                    self.assertRaises(SystemExit) as refused:
                handoff.rehearse(args, run=None, clock=lambda: 0, prepare=self.prepare, owner=self.owner)
            self.assertNotIn(secret, str(refused.exception))
            self.assertIn("without credentials", str(refused.exception))
            self.assertEqual(disposable.call_count, 0)
            self.assertFalse(self.args.state.exists() or self.args.out.exists())

    def test_a_replaceable_state_ancestor_is_refused_before_anything_is_created(self):
        (self.root / "real").mkdir()
        (self.root / "linked").symlink_to(self.root / "real")
        (self.root / "shared").mkdir()
        os.chmod(self.root / "shared", 0o770)
        for ancestor, owner in (("linked", os.getuid()), ("shared", os.getuid()), ("real", os.getuid() + 1)):
            args = SimpleNamespace(**{**vars(self.args), "state": self.root / ancestor / "handoff"})
            with self.subTest(ancestor=ancestor), patch("engineer_rehearse_update.STATE_OWNER", owner), \
                    patch("engineer_acceptance_update.require_disposable") as disposable, \
                    self.assertRaises(SystemExit) as refused:
                handoff.rehearse(args, run=None, clock=lambda: 0, prepare=self.prepare, owner=self.owner)
            self.assertIn("could be replaced by another account", str(refused.exception))
            self.assertEqual(disposable.call_count, 0)
            self.assertFalse(os.path.lexists(args.state) or self.args.out.exists())

    def test_r4_the_integrator_runs_productions_own_fork_identity_check(self):
        import engineer_integrate
        import git_source

        state, seen = self.root / "state", self.root / "identity-seen"
        state.mkdir()
        original = engineer_integrate.ForgePublication.__init__

        def recording(publication, *args, **kwargs):  # in the child: record what the identity check will call
            with seen.open("a") as out:
                out.write(f"{engineer_integrate.remote_key is git_source.remote_key}\n")
            return original(publication, *args, **kwargs)

        with patch.object(engineer_integrate.ForgePublication, "__init__", recording):
            evidence = handoff.handoff(self.args, state, **self.prepare(self.args, state))
        self.assertEqual(handoff.integrate_step(evidence)["state"], "done")
        self.assertEqual(set(seen.read_text().split()), {"True"}, "the integrator's remote_key was patched")

    def test_served_from_rewrites_only_the_forks_url_and_refuses_any_other_network_url(self):
        from engineer_repository_lease import FetchError

        calls = []

        def runner(argv, *rest, **kwargs):
            calls.append(list(argv))
            return SimpleNamespace(ok=True, returncode=0, stdout=b"", stderr=b"")

        serve = handoff.served_from(runner, handoff.FORK_URL, "file:///srv/fork.git")
        serve(["git", "fetch", "--", handoff.FORK_URL, "+refs/heads/*:refs/x/*"])
        self.assertEqual(calls, [["git", "fetch", "--", "file:///srv/fork.git", "+refs/heads/*:refs/x/*"]])
        for other in ("https://github.com/example-org/other.git", handoff.FORK_URL + "/", "HTTPS://github.com/x/y.git",
                      "ssh://git@github.com/example-org/subspace.git", "git://example.com/x.git"):
            with self.subTest(other=other), self.assertRaises(FetchError):
                serve(["git", "ls-remote", "--", other])
        self.assertEqual(len(calls), 1)

        # Through the real source cache: another https remote is refused, and Git is never started for it.
        (self.root / "cache").mkdir(mode=0o700)
        cache = self.prepare(self.args, self.root)["cache_for"](self.root / "cache", serve)
        with self.assertRaises(FetchError):
            cache.remote_tags("https://github.com/example-org/other.git")
        self.assertFalse(any("https://github.com/example-org/other.git" in arg for argv in calls[1:] for arg in argv))

    def test_r5_a_second_stop_signal_during_the_kill_still_reaps_the_child_first(self):
        import signal
        import subprocess

        from engineer_evidence import interrupt_on_termination

        for sig in (signal.SIGINT, signal.SIGTERM):
            child = subprocess.Popen(["sleep", "60"], start_new_session=True)
            real_killpg = os.killpg

            def killpg(pgid, number):
                os.kill(os.getpid(), sig)  # a second stop signal, landing during the kill
                return real_killpg(pgid, number)

            previous = signal.signal(signal.SIGINT, signal.default_int_handler)
            self.addCleanup(signal.signal, signal.SIGINT, previous)
            with self.subTest(signal=sig.name), interrupt_on_termination(), patch("os.killpg", killpg):
                try:
                    handoff.stop(child.pid)
                except KeyboardInterrupt:
                    pass  # it may surface, once the child is reaped
                reaped = True
                try:
                    reaped = os.waitpid(child.pid, os.WNOHANG) != (0, 0)
                except ChildProcessError:
                    reaped = True
                if not reaped:
                    child.kill()
                    child.wait()
                self.assertTrue(reaped, "stop() let the second signal out before the child was reaped")
                with self.assertRaises(ChildProcessError):  # nothing is left to reap
                    os.waitpid(child.pid, os.WNOHANG)

    def test_r5_success_needs_ci_the_merge_and_one_merged_commit_everywhere(self):
        state = self.root / "state"
        state.mkdir()
        good = handoff.handoff(self.args, state, **self.prepare(self.args, state))
        merged = good["pulls"][0]["merge_commit_sha"]
        other = "f" * 40

        def broken(change):
            summary = json.loads(json.dumps(good))
            change(summary)
            return summary

        cases = {
            "ci": lambda s: s["pulls"][0]["ci"][-1].update(conclusion="failure"),
            "merged": lambda s: s["pulls"][0].update(state="open"),
            "merge commit": lambda s: s["pulls"][0].update(merge_commit_sha=other),
            "fork main": lambda s: s["fork"].update(refs=[r if not r.startswith("refs/heads/main ")
                                                          else f"refs/heads/main {other}" for r in s["fork"]["refs"]]),
            "selected": lambda s: handoff.integrate_step(s)["result"].update(mergedCommit=other),
        }
        self.assertEqual(merged, handoff.integrate_step(good)["result"]["mergedCommit"])
        for name, change in cases.items():
            diagnostics = self.root / "evidence-private"
            before = set(diagnostics.glob("*"))
            with self.subTest(disagreeing=name), \
                    patch.object(handoff, "handoff", lambda *a, summary=broken(change), **k: summary), \
                    patch("engineer_acceptance_update.require_disposable"), \
                    redirect_stdout(StringIO()) as out, redirect_stderr(StringIO()) as errors:
                args = SimpleNamespace(**{**vars(self.args), "state": self.root / f"state-{name.replace(' ', '-')}"})
                code = handoff.rehearse(args, run=lambda *a, **k: SimpleNamespace(returncode=0, stdout="t 1\n"),
                                        clock=lambda: 0, prepare=lambda *_: {}, owner=self.owner)
            self.assertEqual(code, 1, f"the handoff passed with its {name} disagreeing")
            shared = errors.getvalue() + out.getvalue()
            self.assertIn("failed: verify: Failure", shared)  # the shared outcome names the check and class only
            [private] = set(diagnostics.iterdir()) - before
            reported = (private / "failure-verify.txt").read_text()  # the reason, in the private diagnostics
            self.assertIn(f"{name} disagree" if name in ("merge commit", "fork main", "selected") else f"{name}: ",
                          reported)

    def shared_text(self):
        [out] = [path for path in (self.root / "evidence").iterdir() if path.is_dir()] if (self.root / "evidence").exists() \
            else [None]
        return "".join(path.read_text() for path in sorted(out.iterdir())), out

    def run_rehearsal(self, **patches):
        def run(*argv, timeout, capture):
            return SimpleNamespace(returncode=0, stdout="tool 1.0\n")

        output, errors = StringIO(), StringIO()
        with patch("engineer_acceptance_update.require_disposable"), redirect_stdout(output), redirect_stderr(errors), \
                patch.multiple(handoff, **patches) if patches else nullcontext():
            code = handoff.rehearse(self.args, run=run, clock=lambda: 0, prepare=self.prepare, owner=self.owner)
        return code, output.getvalue() + errors.getvalue()

    def test_r7_a_passing_run_shares_only_the_closed_projection(self):
        code, printed = self.run_rehearsal()
        self.assertEqual(code, 0, printed)
        shared, out = self.shared_text()
        for leak in ("file://", "https://", str(self.root), "Integrate upstream", "Upstream-Base", "refs/heads"):
            self.assertNotIn(leak, shared + printed.split("Evidence:")[0])
        evidence = json.loads((out / "handoff.json").read_text())
        [pull] = evidence["pulls"]
        self.assertEqual((evidence["checksPassed"], evidence["checksRun"]), (1, 1))  # the guests' 15/15 here
        self.assertEqual({pull["mergeCommit"], evidence["fork"]["main"], evidence["integrate"]["mergedCommit"]},
                         {evidence["integrate"]["mergedCommit"]})
        self.assertEqual((pull["state"], pull["ci"][-1]["conclusion"]), ("merged", "success"))
        line = json.loads(printed.splitlines()[0])
        self.assertEqual(line["mergedCommit"], evidence["integrate"]["mergedCommit"])

    def test_r7_planted_urls_a_planner_result_and_an_exception_message_never_reach_the_shared_output(self):
        real = handoff.handoff
        secret = "https://user:password@example.com/private.git"

        def planted(*args, **kwargs):
            summary = real(*args, **kwargs)
            summary["pulls"][0]["state"] = secret  # a URL where a name belongs: refused, not shared
            return summary

        code, printed = self.run_rehearsal(handoff=planted)
        shared, _ = self.shared_text()
        self.assertEqual(code, 1)
        self.assertNotIn("example.com", shared + printed)
        self.assertIn("handoff: Unshareable", shared)
        for path in list((self.root / "evidence").iterdir()):
            __import__("shutil").rmtree(path)

        def raising(*_args, **_kwargs):
            raise RuntimeError(f"planner said {{'result': {{'repository': '{secret}'}}}} at /srv/private/path")

        diagnostics = self.root / "evidence-private"
        before = set(diagnostics.iterdir())
        code, printed = self.run_rehearsal(handoff=raising)
        shared, _ = self.shared_text()
        self.assertEqual(code, 1)
        for leak in ("example.com", "password", "/srv/private", "planner said"):
            self.assertNotIn(leak, shared + printed)
        self.assertIn("handoff: RuntimeError", shared)
        [private] = set(diagnostics.iterdir()) - before
        self.assertIn("/srv/private/path", (private / "failure-handoff.txt").read_text())

    def test_r7_a_field_outside_the_projection_is_refused_not_dropped(self):
        from engineer_rehearse_update import Unshareable, closed

        _, spec, _ = handoff.handoff_specs()
        with self.assertRaisesRegex(Unshareable, r"handoff.json.raw is not a shareable field"):
            closed({"runs": 1, "raw": {"result": {}}}, spec, "handoff.json")
        for planted in ({"fork": {"head": "file:///srv/fork.git"}}, {"reviews": [{"number": 1, "ci": "https://x.y/z"}]},
                        {"pulls": [{"number": 1, "state": "user:password@example.com"}]}):
            with self.subTest(planted=planted), self.assertRaises(Unshareable):
                closed(planted, spec, "handoff.json")

    def upstream_with(self, files):
        """A one-commit upstream holding files {path: (mode, content)}, links included: its URL and commit."""
        import subprocess

        upstream = self.root / "hostile.git"
        env = {"PATH": "/usr/bin:/bin", "HOME": os.devnull, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
               "GIT_INDEX_FILE": str(self.root / "hostile.index"), "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
               "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}

        def git(*argv, stdin=None):
            return subprocess.run(["git", "--git-dir", str(upstream), *argv], env=env, input=stdin, text=True,
                                  check=True, capture_output=True).stdout.strip()

        subprocess.run(["git", "init", "--quiet", "--bare", str(upstream)], env=env, check=True)
        for path, (mode, content) in files.items():
            git("update-index", "--add", "--cacheinfo", f"{mode},{git('hash-object', '-w', '--stdin', stdin=content)},{path}")
        return url(upstream), git("commit-tree", git("write-tree"), "-m", "hostile")

    def test_r4_a_symlinked_subspace_in_the_upstream_commit_does_not_redirect_a_write(self):
        outside = self.root / "outside"
        outside.mkdir()
        repo, commit = self.upstream_with({".subspace": ("120000", str(outside)), "README": ("100644", "x\n")})
        state = self.root / "fork-state"
        state.mkdir()
        try:
            handoff.make_fork(state, repo, commit)
        except Exception:  # noqa: BLE001 - refusing is fine; writing through the link is not
            pass
        self.assertEqual(list(outside.iterdir()), [])

    def test_r4_git_reads_no_config_or_hooks_from_the_forked_tree(self):
        marker = self.root / "hook-ran"
        repo, commit = self.upstream_with({
            ".gitconfig": ("100644", "[core]\n\thooksPath = hooks\n"),
            "hooks/pre-commit": ("100755", f"#!/bin/sh\ntouch {marker}\n"),
            "hooks/post-commit": ("100755", f"#!/bin/sh\ntouch {marker}\n")})
        state = self.root / "fork-state"
        state.mkdir()
        _, head = handoff.make_fork(state, repo, commit)
        self.assertFalse(marker.exists(), "Git ran a hook configured by the forked commit's own files")
        files = handoff.git("--git-dir", str(state / "private-fork.git"), "ls-tree", "-r", "--name-only", head)
        self.assertIn(".subspace/engineer-checks.json", files.splitlines())

    def test_r4_a_symlink_then_dotdot_state_is_refused_before_anything_is_made(self):
        other = self.root / "other"
        (other / "deep").mkdir(parents=True)
        os.chmod(other, 0o777)
        self.addCleanup(os.chmod, other, 0o700)
        (self.root / "link").symlink_to(other / "deep")
        args = SimpleNamespace(**{**vars(self.args), "state": Path(f"{self.root}/link/../handoff")})
        with patch("engineer_acceptance_update.require_disposable"), self.assertRaises(SystemExit) as refused, \
                redirect_stdout(StringIO()), redirect_stderr(StringIO()):
            handoff.rehearse(args, run=lambda *a, **k: SimpleNamespace(returncode=0, stdout="t 1\n"),
                             clock=lambda: 0, prepare=self.prepare, owner=self.owner)
        self.assertIn("--state", str(refused.exception))
        self.assertFalse(os.path.lexists(other / "handoff"))

    def test_r4_an_interrupt_right_after_fork_still_stops_the_child(self):
        import signal
        import time

        pids, real_fork = self.root / "pids", os.fork

        def fork():
            pid = real_fork()
            if pid:
                os.kill(os.getpid(), signal.SIGINT)  # delivered at once unless the parent masked it
            return pid

        def work():
            pids.write_text(str(os.getpid()))
            time.sleep(60)

        previous = signal.signal(signal.SIGINT, signal.default_int_handler)
        self.addCleanup(signal.signal, signal.SIGINT, previous)
        with patch("os.fork", fork), self.assertRaises(KeyboardInterrupt), redirect_stderr(StringIO()):
            handoff.as_engineer(None, self.root, work)
        for _ in range(60):
            if pids.exists() and pids.read_text():
                break
            time.sleep(0.05)
        child = int(pids.read_text()) if pids.exists() and pids.read_text() else None
        if child is None:
            return  # the child was stopped before it could start its work
        alive = True
        try:
            alive = os.waitpid(child, os.WNOHANG) == (0, 0)
        except ChildProcessError:
            alive = False
        if alive:
            os.kill(child, signal.SIGKILL)
            os.waitpid(child, 0)
        self.assertFalse(alive, "the child outlived the interrupt, after the lock would have gone")

    def test_r6_the_update_rehearsal_is_loaded_from_the_proved_file_not_sys_path(self):
        installer, decoy = self.root / "archive" / "subspace-installer", self.root / "decoy"
        for top in ("lib", "tests"):
            (installer / top).mkdir(parents=True)
        decoy.mkdir()
        marker = self.root / "decoy-imported"
        (decoy / "engineer_rehearse_update.py").write_text(f"open({str(marker)!r}, 'w').close()\n")
        (installer / "tests" / "engineer_rehearse_update.py").write_text(
            "def guard(invoked, siblings):\n    return ('proved', siblings)\n")
        with patch.dict(sys.modules), patch.object(sys, "path", [str(decoy), *sys.path]), \
                patch.object(handoff, "untrusted_path", return_value=None):
            sys.modules.pop("engineer_rehearse_update", None)
            found = handoff.guard(str(installer / "tests" / "engineer_rehearse_handoff.py"))
        self.assertEqual(found, ("proved", ("engineer_rehearse_update.py", "engineer_prepare_update.py")))
        self.assertFalse(marker.exists())
        (installer / "lib" / "__pycache__").mkdir()
        with self.assertRaises(SystemExit) as refused, patch.object(handoff, "untrusted_path", return_value=None):
            handoff.guard(str(installer / "tests" / "engineer_rehearse_handoff.py"))
        self.assertIn("is bytecode, not proved source", str(refused.exception))

    def test_r6_a_one_slash_file_url_is_refused_and_git_starts_no_ssh(self):
        import subprocess

        ssh_ran = self.root / "ssh-ran"
        mirror = self.root / "mirror.git"
        handoff.git("init", "--quiet", "--bare", str(mirror))
        args = SimpleNamespace(**{**vars(self.args), "subspace_repo": f"file:{mirror}"})
        with self.assertRaises(SystemExit) as refused, patch("engineer_acceptance_update.require_disposable"):
            handoff.rehearse(args, run=None, clock=lambda: 0, prepare=self.prepare, owner=self.owner)
        self.assertIn("must be a file:// mirror", str(refused.exception))
        probe = {"GIT_SSH_COMMAND": f"sh -c 'touch {ssh_ran}; exit 1'"}
        with self.assertRaises(subprocess.CalledProcessError):  # and the harness's own Git refuses any transport
            handoff.git("--git-dir", str(mirror), "fetch", f"file:{mirror}", env=probe)
        with self.assertRaises(subprocess.CalledProcessError):
            handoff.git("--git-dir", str(mirror), "ls-remote", "ssh://git@example.com/x.git", env=probe)
        self.assertFalse(ssh_ran.exists())
        handoff.git("--git-dir", str(mirror), "ls-remote", mirror.as_uri())  # file:// still works

    def gone(self, pid):
        import time

        for _ in range(100):  # orphaned members are reaped by init once killed
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return True
            time.sleep(0.05)
        os.kill(pid, 9)
        return False

    def test_r6_two_stop_signals_while_waiting_still_end_with_the_child_reaped_and_its_group_gone(self):
        import signal
        import subprocess
        import threading
        import time

        pids = self.root / "pids"

        def work():
            sleeper = subprocess.Popen(["sleep", "60"])
            pids.write_text(f"{os.getpid()} {sleeper.pid}")
            time.sleep(60)

        def interrupt():
            # Only the main thread may take them, as in the real single-threaded parent.
            signal.pthread_sigmask(signal.SIG_BLOCK, [signal.SIGINT, signal.SIGTERM])
            while not (pids.exists() and pids.read_text()):
                time.sleep(0.01)
            os.kill(os.getpid(), signal.SIGINT)
            os.kill(os.getpid(), signal.SIGTERM)  # the second, right after the first

        previous = signal.signal(signal.SIGINT, signal.default_int_handler)
        self.addCleanup(signal.signal, signal.SIGINT, previous)
        threading.Thread(target=interrupt, daemon=True).start()
        started = time.monotonic()
        with self.assertRaises(KeyboardInterrupt), redirect_stderr(StringIO()):
            handoff.as_engineer(None, self.root, work)
        self.assertLess(time.monotonic() - started, 30)
        child, grandchild = map(int, pids.read_text().split())
        with self.assertRaises(ChildProcessError):
            os.waitpid(child, os.WNOHANG)
        self.assertTrue(self.gone(grandchild), "the child's group outlived the stop signals")
        self.assertIs(signal.getsignal(signal.SIGINT), signal.default_int_handler)  # the handlers are put back

    def test_r6_no_handler_signals_the_child_once_it_is_reaped(self):
        import signal

        real_waitpid, events = os.waitpid, []

        def waitpid(pid, options):
            found = real_waitpid(pid, options)
            if found[0] == pid:
                events.append("reaped")
                os.kill(os.getpid(), signal.SIGINT)  # a stop signal landing right after the reap
            return found

        real_kill_group = handoff.kill_group

        def kill_group(pid):
            events.append("kill")
            real_kill_group(pid)

        def interrupt(*_):
            raise RuntimeError("the parent fails while it waits")

        previous = signal.signal(signal.SIGINT, signal.default_int_handler)
        self.addCleanup(signal.signal, signal.SIGINT, previous)
        self.addCleanup(signal.signal, signal.SIGALRM, signal.signal(signal.SIGALRM, interrupt))
        for path, work in (("normal", lambda: {"ok": True}), ("stop", lambda: __import__("time").sleep(60))):
            events.clear()
            with self.subTest(path=path), patch("os.waitpid", waitpid), patch.object(handoff, "kill_group", kill_group), \
                    redirect_stderr(StringIO()):
                if path == "stop":
                    signal.setitimer(signal.ITIMER_REAL, 0.5)
                with self.assertRaises((KeyboardInterrupt, RuntimeError)):
                    handoff.as_engineer(None, self.root, work)
                self.assertIn("reaped", events)
                self.assertNotIn("kill", events[events.index("reaped"):], events)

    def test_r7_a_double_forked_session_leaves_nothing_alive_on_every_path(self):
        import signal
        import time

        escaped = self.root / "escaped"

        def escape(then):
            def work():
                first = os.fork()
                if first == 0:  # into a session of its own, then a grandchild that outlives its parent
                    os.setsid()
                    grandchild = os.fork()
                    if grandchild == 0:
                        time.sleep(60)  # Keep the inherited result descriptor open until teardown.
                        os._exit(0)
                    escaped.write_text(str(grandchild))
                    os._exit(0)
                os.waitpid(first, 0)
                return then()

            return work

        def interrupt(*_):
            raise RuntimeError("the parent fails while it waits")

        self.addCleanup(signal.signal, signal.SIGALRM, signal.signal(signal.SIGALRM, interrupt))
        for path, then, raised in (("normal", lambda: {"ok": True}, None),
                                   ("non-zero exit", lambda: (_ for _ in ()).throw(SystemExit(3)), RuntimeError),
                                   ("stop", lambda: time.sleep(60), RuntimeError)):
            escaped.unlink(missing_ok=True)
            with self.subTest(path=path), redirect_stderr(StringIO()):
                if path == "stop":
                    signal.setitimer(signal.ITIMER_REAL, 1.0)
                if raised:
                    with self.assertRaises(raised):
                        handoff.as_engineer(None, self.root, escape(then))
                else:
                    handoff.as_engineer(None, self.root, escape(then))
                sleeper = int(escaped.read_text())
                alive = self.alive(sleeper)
                if alive:
                    os.kill(sleeper, 9)
                self.assertFalse(alive, "a double-forked session outlived as_engineer")
                self.assertEqual(handoff.children(), [])

    @staticmethod
    def alive(pid):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        with open(f"/proc/{pid}/stat") as stat_file:  # an unreaped zombie is not running
            return stat_file.read().rsplit(")", 1)[1].split()[0] != "Z"

    def test_r7_a_parent_that_cannot_be_a_subreaper_refuses_to_run(self):
        forked = []
        with patch.object(handoff, "subreaper", return_value=False), \
                patch("os.fork", side_effect=lambda: forked.append(1) or 0), \
                self.assertRaisesRegex(RuntimeError, "child subreaper.*the guest needs"):
            handoff.as_engineer(None, self.root, lambda: {})
        self.assertEqual(forked, [])

    def test_r6_a_non_zero_child_exit_leaves_no_process_from_its_group(self):
        import subprocess

        pids = self.root / "pids"

        def work():
            sleeper = subprocess.Popen(["sleep", "60"])
            pids.write_text(str(sleeper.pid))
            raise SystemExit(3)

        with self.assertRaisesRegex(RuntimeError, "failed"), redirect_stderr(StringIO()):
            handoff.as_engineer(None, self.root, work)
        self.assertTrue(self.gone(int(pids.read_text())), "a process from the failed child's group kept running")

    def test_r6_a_zero_exit_leaves_no_process_from_its_group_either(self):
        import subprocess

        pids = self.root / "pids"

        def work():
            pids.write_text(str(subprocess.Popen(["sleep", "60"]).pid))
            return {"ok": True}

        self.assertEqual(handoff.as_engineer(None, self.root, work), {"ok": True})
        self.assertTrue(self.gone(int(pids.read_text())))

    def test_without_the_disposable_marker_nothing_is_made(self):
        errors = StringIO()
        with redirect_stderr(errors):
            code = handoff.rehearse(self.args, run=None, clock=lambda: 0, prepare=self.prepare, owner=self.owner)
        self.assertEqual(code, 1)
        self.assertIn("disposable VM marker", errors.getvalue())
        self.assertFalse(self.args.state.exists())

    def test_a_foreign_scratch_is_refused_before_anything_changes(self):
        self.args.scratch = self.root / "scratch"
        with patch("engineer_acceptance_update.require_disposable") as disposable, \
                self.assertRaises(SystemExit) as refused:
            handoff.rehearse(self.args, run=None, clock=lambda: 0, prepare=self.prepare, owner=self.owner)
        self.assertIn(f"must be the Engineer's update scratch, {UPDATE_SCRATCH}", str(refused.exception))
        self.assertEqual(disposable.call_count, 0)
        self.assertFalse(self.args.state.exists() or self.args.out.exists())

    def test_a_handoff_rehearsal_writes_its_evidence(self):
        def run(*argv, timeout, capture):
            return SimpleNamespace(returncode=0, stdout="tool 1.0\n")

        output = StringIO()
        with patch("engineer_acceptance_update.require_disposable"), redirect_stdout(output):
            code = handoff.rehearse(self.args, run=run, clock=lambda: 0, prepare=self.prepare, owner=self.owner)
        self.assertEqual(code, 0, output.getvalue())
        line = json.loads(output.getvalue().splitlines()[0])
        self.assertEqual((line["integrate"], line["pulls"]), ("done", 1))
        [out] = [path for path in self.args.out.iterdir() if path.is_dir()]
        self.assertEqual(json.loads((out / "handoff.json").read_text())["pulls"][0]["state"], "merged")


if __name__ == "__main__":
    unittest.main()
