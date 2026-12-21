"""Exercise fleet-job push (lib/fleet_job.py) against git remotes in temporary directories: what it pushes, where,
with which hooks and configuration, and what it refuses. No root, no real users; the officer is named through the
test overrides, which the installed command drops."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

from fleet_job_support import (Fleet, SCRIPT, fleet_job, no_leftover_processes, stop_fleet_processes,
                               wait_for)

tearDownModule = no_leftover_processes


class FleetJobPushTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.base = Path(self.directory.name)
        self.fleet = Fleet(self.base)
        self.addCleanup(stop_fleet_processes, self.fleet.root)
        self.remote = self.base / "remote.git"
        self.git(self.base, "init", "--quiet", "--bare", "--initial-branch=main", str(self.remote))
        self.work = self.base / "work"
        self.git(self.base, "clone", "--quiet", str(self.remote), str(self.work))
        self.git(self.work, "switch", "--quiet", "-c", "feature")

    def git(self, cwd, *args, check=True, git_dir=None):
        if git_dir is not None:
            args = ("--git-dir", str(git_dir), *args)
        env = {**os.environ, "GIT_AUTHOR_NAME": "Fixture", "GIT_AUTHOR_EMAIL": "fixture@example.com",
               "GIT_COMMITTER_NAME": "Fixture", "GIT_COMMITTER_EMAIL": "fixture@example.com",
               "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1"}
        return subprocess.run(["git", *args], cwd=cwd, env=env, check=check, capture_output=True,
                               text=True).stdout.strip()

    def commit(self, message):
        self.git(self.work, "commit", "--quiet", "--allow-empty", "-m", message)
        return self.git(self.work, "rev-parse", "HEAD")

    def remote_head(self):
        return self.git(self.base, "ls-remote", str(self.remote), "refs/heads/feature").split("\t")[0] or None

    def push(self, head, *options, extra=None):
        return self.fleet.run("alpha", "push", "--repo", "demo", "--branch", "feature", "--head", head, *options,
                              cwd=self.work, extra=extra)

    def bare(self, name):
        path = self.base / f"{name}.git"
        self.git(self.base, "init", "--quiet", "--bare", "--initial-branch=main", str(path))
        return path

    def head_of_main(self, remote):
        return self.git(self.base, "ls-remote", str(remote), "refs/heads/main").split("\t")[0] or None

    def head_of(self, remote):
        return self.git(self.base, "ls-remote", str(remote), "refs/heads/feature").split("\t")[0] or None

    def test_the_branch_moving_while_the_push_waits_refuses_the_push(self):
        head = self.commit("checked")
        self.fleet.hold()
        self.addCleanup(lambda: self.fleet.held is not None and self.fleet.release())
        pusher = self.fleet.start("alpha", "push", "--repo", "demo", "--branch", "feature", "--head", head,
                                  cwd=self.work)
        self.addCleanup(lambda: pusher.stdout.close())
        wait_for(lambda: (r := self.fleet.record("alpha", "queued")) and r.get("waitingOn"), message="the queued push")
        moved = self.commit("moved meanwhile")
        self.fleet.release()
        self.assertEqual(pusher.wait(timeout=60), 1)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"]), ("refused", "checkout-mismatch"))
        self.assertNotIn(self.remote_head(), (head, moved))

    def test_the_skip_check_push_and_check_after_use_the_push_url(self):
        head = self.commit("one")
        for setting in ("pushurl", "pushInsteadOf"):
            with self.subTest(setting=setting):
                fetch, push = self.bare(f"fetch-{setting}"), self.bare(f"push-{setting}")
                self.git(self.work, "push", "--quiet", str(fetch), "feature")  # Already there: no skip from it.
                self.git(self.work, "remote", "set-url", "origin", str(fetch))
                if setting == "pushurl":
                    self.git(self.work, "config", "remote.origin.pushurl", str(push))
                else:
                    self.git(self.work, "config", f"url.{push}.pushInsteadOf", str(fetch))
                completed = self.push(head)
                self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
                record = self.fleet.record("alpha")
                self.assertEqual((record["state"], record["remoteSha"]), ("finished", head))
                self.assertEqual(self.head_of(push), head)
                if setting == "pushurl":
                    self.git(self.work, "config", "--unset-all", "remote.origin.pushurl")
                else:
                    self.git(self.work, "config", "--unset-all", f"url.{push}.pushInsteadOf")

    def test_several_push_urls_are_refused(self):
        head = self.commit("one")
        first, second = self.bare("first"), self.bare("second")
        self.git(self.work, "config", "remote.origin.pushurl", str(first))
        self.git(self.work, "config", "--add", "remote.origin.pushurl", str(second))
        completed = self.push(head)
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"]), ("refused", "push-destination-ambiguous"))
        self.assertEqual((self.head_of(first), self.head_of(second), self.remote_head()), (None, None, None))

    def test_a_signed_push_is_refused_before_anything_runs(self):
        head = self.commit("one")
        stubs = self.base / "stubs"
        stubs.mkdir()
        adapter = stubs / "subspace-github-officer"
        adapter.write_text(f'#!/bin/sh\ntouch "{self.base}/adapter-ran"\n')
        adapter.chmod(0o755)
        self.fleet.hold()  # A push that reached the lock would wait or be refused there, not here.
        self.addCleanup(lambda: self.fleet.held is not None and self.fleet.release())
        completed = self.push(head, "--signed", extra={"PATH": f"{stubs}:{os.environ['PATH']}"})
        self.assertEqual(completed.returncode, 2, completed.stdout + completed.stderr)
        self.assertIn("signed pushes need a Stargate adapter that accepts an expected head", completed.stderr)
        self.assertIn("subspace-github-officer push directly", completed.stderr)
        self.assertEqual(list((self.fleet.root / "alpha").iterdir()), [])
        self.assertFalse((self.base / "adapter-ran").exists())
        self.assertFalse((self.base / "home-alpha" / ".local").exists())
        self.assertIsNone(self.remote_head())

    def test_git_pushes_the_checked_sha_itself(self):
        head = "a" * 40
        supervisor = fleet_job.Supervisor({
            "root": str(self.fleet.root), "timeout": None, "remote": "origin", "cwd": str(self.work),
            "record": {"officer": "alpha", "branch": "feature", "head": head, "repository": "demo"}})
        command = supervisor.push_command(Path("/hooks"))
        self.assertEqual(command[command.index("push"):],
                         ["push", "--no-follow-tags", "--recurse-submodules=no", "--no-signed",
                          "--receive-pack=git-receive-pack", "--end-of-options", "origin",
                          f"{head}^{{commit}}:refs/heads/feature"])
        self.assertEqual(command[:command.index("push")],
                         ["git", "-c", "core.hooksPath=/hooks", "-c", "push.pushOption=",
                          "-c", "remote.origin.mirror=false", "-c", "http.followRedirects=false"])

    def slow_hook(self):
        """A pre-push hook that says it started, then waits for the test to release it; returns the head of a
        commit with a tracked file."""
        hooks = self.base / "hooks"
        hooks.mkdir()
        (hooks / "pre-push").write_text(f"""#!/bin/sh
echo started >> "{self.base}/hook-runs"
while [ ! -e "{self.base}/release" ]; do sleep 0.05; done
echo ended >> "{self.base}/hook-runs"
""")
        (hooks / "pre-push").chmod(0o755)
        self.git(self.work, "config", "core.hooksPath", str(hooks))
        return self.tracked()

    def tracked(self):
        (self.work / "tracked.txt").write_text("checked\n")
        self.git(self.work, "add", "tracked.txt")
        return self.commit("tracked")

    def hook_runs(self):
        path = self.base / "hook-runs"
        return path.read_text().split() if path.exists() else []

    def start_push(self, head, *options):
        pusher = self.fleet.start("alpha", "push", "--repo", "demo", "--branch", "feature", "--head", head, *options,
                                  cwd=self.work)
        self.addCleanup(pusher.stdout.close)
        self.addCleanup(pusher.wait, timeout=60)
        self.addCleanup(lambda: (self.base / "release").touch())
        return pusher

    def test_a_checkout_changed_while_the_hooks_run_is_refused_before_anything_is_sent(self):
        head = self.slow_hook()
        pusher = self.start_push(head)
        wait_for(lambda: self.hook_runs() == ["started"], message="the hook")
        (self.work / "tracked.txt").write_text("changed while the hooks ran\n")
        (self.work / "new.txt").write_text("untracked\n")
        (self.base / "release").touch()
        output = pusher.communicate(timeout=60)[0]
        self.assertEqual(pusher.returncode, 1, output)
        self.assertIn("refused the push: the checkout changed while the hooks ran", output)
        self.assertIn("failed (checkout-changed-during-hooks)", output)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"], record["remoteSha"]),
                         ("failed", "checkout-changed-during-hooks", None))
        self.assertIsNone(self.remote_head())

    def test_a_pre_push_hook_that_changes_the_checkout_has_its_push_refused(self):
        for change, script in (("tracked", 'echo "edited by the hook" > tracked.txt'),
                               ("untracked", "echo new > added-by-the-hook.txt")):
            with self.subTest(change=change):
                self.setUp()
                hooks = self.base / "hooks"
                hooks.mkdir()
                (hooks / "pre-push").write_text(f"#!/bin/sh\n{script}\n")
                (hooks / "pre-push").chmod(0o755)
                self.git(self.work, "config", "core.hooksPath", str(hooks))
                head = self.tracked()
                completed = self.push(head)
                self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
                record = self.fleet.record("alpha")
                self.assertEqual((record["reason"], record["remoteSha"]), ("checkout-changed-during-hooks", None))
                self.assertIsNone(self.remote_head())

    def test_a_change_after_the_guard_is_still_caught_when_the_push_ends(self):
        head = self.tracked()
        # Once git push has returned, so after the guard's question: the check after the push is the backstop.
        extra = self.stub_git("push", f"Path({str(self.work / 'tracked.txt')!r}).write_text('late')", after=True)
        completed = self.push(head, extra=extra)
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"], record["remoteSha"]),
                         ("failed", "checkout-changed-during-push", head))

    def test_a_step_the_checkouts_hook_reports_is_the_pushs_step(self):
        hooks = self.base / "hooks"
        hooks.mkdir()
        (hooks / "pre-push").write_text('#!/bin/sh\necho check:demo >> "$FLEET_JOB_EVENTS"\n')
        (hooks / "pre-push").chmod(0o755)
        self.git(self.work, "config", "core.hooksPath", str(hooks))
        completed = self.push(self.commit("one"))
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual(self.fleet.record("alpha")["step"], "check:demo")

    def test_the_guard_keeps_a_failing_hooks_status_and_asks_only_after_the_hook_passed(self):
        guard = self.base / "guard"
        guard.write_text(fleet_job.GUARD_HOOK)
        hook = self.base / "pre-push"
        check = self.base / "check"
        url = str(self.remote)
        for status, answer, expected in ((7, None, 7), (0, "unchanged", 0), (0, "changed", 1)):
            with self.subTest(status=status, answer=answer):
                hook.write_text(f"#!/bin/sh\nexit {status}\n")
                hook.chmod(0o755)
                check.unlink(missing_ok=True)
                Path(f"{check}.answer").unlink(missing_ok=True)
                if answer:
                    Path(f"{check}.answer").write_text(answer)
                env = {**os.environ, "FLEET_JOB_PUSH_URL": url, "FLEET_JOB_PRE_PUSH": str(hook),
                       "FLEET_JOB_REFUSED": str(self.base / "refused"), "FLEET_JOB_CHECK": str(check)}
                completed = subprocess.run(["sh", str(guard), "origin", url], env=env, stdin=subprocess.DEVNULL,
                                           capture_output=True, text=True, timeout=60)
                self.assertEqual(completed.returncode, expected, completed.stderr)
                self.assertEqual(check.exists(), status == 0)

    def test_a_checkout_left_alone_while_the_hooks_run_pushes_as_before(self):
        head = self.slow_hook()
        pusher = self.start_push(head)
        wait_for(lambda: self.hook_runs() == ["started"], message="the hook")
        (self.base / "release").touch()
        output = pusher.communicate(timeout=60)[0]
        self.assertEqual(pusher.returncode, 0, output)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"], record["remoteSha"]), ("finished", None, head))

    def test_two_pushes_from_one_checkout_never_overlap(self):
        head = self.slow_hook()
        first = self.start_push(head)
        wait_for(lambda: self.hook_runs() == ["started"], message="the first hook")
        [running] = self.fleet.records("alpha")
        checkout = next(lock for lock in running["holding"] if lock.startswith("checkout:"))
        self.assertEqual(running["holding"], [checkout, "fleet"])
        # Refused at once without waiting, by the checkout's lock, which comes before the fleet lock.
        refused = self.push(head, "--no-wait")
        self.assertEqual(refused.returncode, 75, refused.stdout + refused.stderr)
        self.assertIn(f"the {checkout} lock is held by job {running['job']}", refused.stdout + refused.stderr)
        # Waiting, it queues on the checkout and runs no hook until the first push has ended.
        second = self.start_push(head, "--wait")
        wait_for(lambda: any(record.get("waitingOn") == checkout for record in self.fleet.records("alpha")),
                 message="the second push queued on the checkout")
        self.assertEqual(self.hook_runs(), ["started"])
        (self.base / "release").touch()
        self.assertEqual(first.wait(timeout=60), 0)
        self.assertEqual(second.wait(timeout=60), 0)
        self.assertEqual(self.hook_runs(), ["started", "ended"])
        states = sorted((record["state"], record.get("reason")) for record in self.fleet.records("alpha"))
        self.assertEqual(states, [("finished", None), ("refused", "lock-busy"), ("skipped", "already-landed")])

    def stub_git(self, trigger, action, *, after=False):
        """A git on PATH that runs Python action once, before (or after) the real git, on the first call whose
        arguments include trigger; returns the environment that puts it first."""
        stubs = self.base / "stubs"
        stubs.mkdir()
        (stubs / "git").write_text(f"""#!{sys.executable}
import os, subprocess, sys
from pathlib import Path
mark = Path({str(self.base / "stub-ran")!r})
hit = {trigger!r} in sys.argv[1:] and not mark.exists()
def act():
    mark.touch()
    {action}
if hit and not {after!r}:
    act()
status = subprocess.run(["/usr/bin/git", *sys.argv[1:]]).returncode
if hit and {after!r}:
    act()
sys.exit(status)
""")
        (stubs / "git").chmod(0o755)
        return {"PATH": f"{stubs}:{os.environ['PATH']}"}

    def configure(self, *args):
        return f"subprocess.run(['/usr/bin/git', '-C', {str(self.work)!r}, 'config', *{list(args)!r}], check=True)"

    def test_a_change_right_after_the_snapshot_is_refused_before_anything_is_sent(self):
        head = self.tracked()
        # Once the snapshot's last read has returned, before any check of it: nothing in between is missed, and
        # the guard asks with no pre-push hook of the checkout's own.
        extra = self.stub_git("--porcelain=v2", f"Path({str(self.work / 'tracked.txt')!r}).write_text('late')",
                              after=True)
        completed = self.push(head, extra=extra)
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"], record["remoteSha"]),
                         ("failed", "checkout-changed-during-hooks", None))
        self.assertIsNone(self.remote_head())

    def test_a_destination_changed_at_launch_is_refused_before_anything_is_sent(self):
        head = self.commit("one")
        other = self.bare("other")
        completed = self.push(head, extra=self.stub_git("push", self.configure("remote.origin.pushurl", str(other))))
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        self.assertIn("refused a push to a URL other than the checked one", completed.stdout)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"]), ("failed", "push-destination-changed"))
        self.assertEqual((self.remote_head(), self.head_of(other)), (None, None))

    def test_a_push_url_added_at_launch_receives_nothing(self):
        head = self.commit("one")
        other = self.bare("other")
        self.git(self.work, "config", "remote.origin.pushurl", str(self.remote))
        completed = self.push(head, extra=self.stub_git("push", self.configure("--add", "remote.origin.pushurl",
                                                                               str(other))))
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"], record["remoteSha"]),
                         ("failed", "push-destination-changed", head))
        self.assertEqual((self.remote_head(), self.head_of(other)), (head, None))

    def test_a_destination_that_rewriting_would_change_again_is_refused(self):
        head = self.commit("one")
        middle, final = self.bare("middle"), self.bare("final")
        # origin's URL becomes middle in one pass, as git push applies it; middle read directly becomes final.
        self.git(self.work, "config", f"url.{middle}.insteadOf", str(self.remote))
        self.git(self.work, "config", f"url.{final}.insteadOf", str(middle))
        completed = self.push(head)
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"]), ("refused", "push-destination-rewritten"))
        self.assertEqual((self.remote_head(), self.head_of(middle), self.head_of(final)), (None, None, None))

    def test_the_hooks_see_the_remote_name_and_the_checked_url(self):
        hooks = self.base / "hooks"
        hooks.mkdir()
        (hooks / "pre-push").write_text(f'#!/bin/sh\necho "$1|$2|$PRE_COMMIT_REMOTE_NAME" > "{self.base}/seen"\n')
        (hooks / "pre-push").chmod(0o755)
        self.git(self.work, "config", "core.hooksPath", str(hooks))
        head = self.commit("one")
        completed = self.push(head)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual((self.base / "seen").read_text(), f"origin|{self.remote}|\n")

    def test_untracked_files_count_even_when_the_configuration_hides_them(self):
        head = self.slow_hook()
        self.git(self.work, "config", "status.showUntrackedFiles", "no")
        (self.work / "before.txt").write_text("untracked\n")
        refused = self.push(head)
        self.assertEqual(refused.returncode, 1, refused.stdout + refused.stderr)
        [first] = self.fleet.records("alpha")
        self.assertEqual(first["reason"], "worktree-dirty")
        (self.work / "before.txt").unlink()
        pusher = self.start_push(head)
        wait_for(lambda: self.hook_runs() == ["started"], message="the hook")
        (self.work / "during.txt").write_text("untracked\n")
        (self.base / "release").touch()
        self.assertEqual(pusher.wait(timeout=60), 1)
        [second] = [record for record in self.fleet.records("alpha") if record["job"] != first["job"]]
        self.assertEqual(second["reason"], "checkout-changed-during-hooks")

    def test_a_path_that_is_not_utf8_is_read_without_breaking_the_supervisor(self):
        head = self.slow_hook()
        name = os.path.join(os.fsencode(str(self.work)), b"caf\xe9.txt")
        with open(name, "wb") as untracked:
            untracked.write(b"x")
        refused = self.push(head)
        self.assertEqual(refused.returncode, 1, refused.stdout + refused.stderr)
        [first] = self.fleet.records("alpha")
        self.assertEqual(first["reason"], "worktree-dirty")
        os.unlink(name)
        pusher = self.start_push(head)
        wait_for(lambda: self.hook_runs() == ["started"], message="the hook")
        with open(name, "wb") as untracked:
            untracked.write(b"x")
        (self.base / "release").touch()
        self.assertEqual(pusher.wait(timeout=60), 1)
        [second] = [record for record in self.fleet.records("alpha") if record["job"] != first["job"]]
        self.assertEqual(second["reason"], "checkout-changed-during-hooks")

    def test_a_remote_path_with_spaces_works(self):
        head = self.commit("one")
        spaced = self.bare("a remote with spaces")
        self.git(self.work, "remote", "set-url", "origin", str(spaced))
        completed = self.push(head)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual((self.fleet.record("alpha")["remoteSha"], self.head_of(spaced)), (head, head))

    def remote_refs(self, remote=None):
        out = self.git(self.base, "for-each-ref", "--format=%(refname)", git_dir=remote or self.remote)
        return out.split()

    def assert_only_the_branch(self, completed, head, also=()):
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual(self.fleet.record("alpha")["state"], "finished")
        self.assertEqual(self.remote_refs(), sorted(["refs/heads/feature", *also]))
        self.assertEqual(self.head_of(self.remote), head)

    def published_main(self):
        """A main branch on the remote and its remote-tracking ref, which git compares a push's commits with when
        it looks for submodule commits to push or check, and negotiates from."""
        self.commit("base")
        self.git(self.work, "push", "--quiet", "origin", "HEAD:refs/heads/main")
        self.git(self.work, "fetch", "--quiet", "origin")

    def test_a_reachable_annotated_tag_does_not_follow_the_branch(self):
        head = self.commit("one")
        self.git(self.work, "tag", "--annotate", "--message", "release", "v1.0")
        self.git(self.work, "config", "push.followTags", "true")
        self.assert_only_the_branch(self.push(head), head)

    def test_a_submodule_commit_is_not_pushed_or_checked(self):
        library = self.bare("library")
        published = self.base / "library"
        self.git(self.base, "clone", "--quiet", str(library), str(published))
        self.git(published, "commit", "--quiet", "--allow-empty", "-m", "published")
        self.git(published, "push", "--quiet", "origin", "HEAD:refs/heads/main")
        self.published_main()
        self.git(self.work, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", str(library), "library")
        self.git(self.work / "library", "commit", "--quiet", "--allow-empty", "-m", "only here")
        self.git(self.work, "add", "library")
        head = self.commit("library moved")
        for setting in (("push.recurseSubmodules", "on-demand"), ("push.recurseSubmodules", "check"),
                        ("submodule.recurse", "true")):
            with self.subTest(setting=setting):
                self.git(self.work, "config", *setting)
                self.git(self.base, "update-ref", "-d", "refs/heads/feature", git_dir=self.remote, check=False)
                self.assert_only_the_branch(self.push(head), head, also=["refs/heads/main"])
                self.assertEqual(self.head_of_main(library), self.git(published, "rev-parse", "HEAD"))
                self.git(self.work, "config", "--unset", setting[0])

    def test_a_signed_push_configured_for_every_push_is_not_signed(self):
        head = self.commit("one")
        # This remote cannot take a signed push: with push.gpgSign=true alone, git refuses to push.
        self.git(self.work, "config", "push.gpgSign", "true")
        self.assert_only_the_branch(self.push(head), head)

    def test_configured_push_options_are_not_sent(self):
        head = self.commit("one")
        self.git(self.base, "config", "receive.advertisePushOptions", "true", git_dir=self.remote)
        hook = self.remote / "hooks" / "pre-receive"
        hook.write_text(f'#!/bin/sh\necho "${{GIT_PUSH_OPTION_COUNT:-none}}" > "{self.base}/options"\n')
        hook.chmod(0o755)
        self.git(self.work, "config", "push.pushOption", "ci.skip")
        self.assert_only_the_branch(self.push(head), head)
        self.assertEqual((self.base / "options").read_text(), "0\n")

    def test_a_mirror_remote_and_its_push_refspecs_push_only_the_branch(self):
        head = self.commit("one")
        self.git(self.work, "branch", "other")
        self.git(self.work, "tag", "--annotate", "--message", "release", "v1.0")
        self.git(self.work, "config", "remote.origin.push", "+refs/*:refs/*")
        self.assert_only_the_branch(self.push(head), head)
        for ref in self.remote_refs():
            self.git(self.base, "update-ref", "-d", ref, git_dir=self.remote)
        self.git(self.work, "config", "remote.origin.mirror", "true")
        self.assert_only_the_branch(self.push(head), head)

    def test_a_configured_receive_pack_command_never_runs(self):
        head = self.commit("one")
        self.git(self.work, "config", "remote.origin.receivepack", f'touch "{self.base}/ran"; git-receive-pack')
        self.assert_only_the_branch(self.push(head), head)
        self.assertFalse((self.base / "ran").exists())

    def test_a_remote_helper_is_refused_and_never_runs(self):
        head = self.commit("one")
        stubs = self.base / "stubs"
        stubs.mkdir()
        (stubs / "git-remote-fake").write_text(f'#!/bin/sh\ntouch "{self.base}/ran"\nexit 1\n')
        (stubs / "git-remote-fake").chmod(0o755)
        extra = {"PATH": f"{stubs}:{os.environ['PATH']}"}
        for setting in (("remote.origin.vcs", "fake"), ("remote.origin.url", f"fake::{self.remote}")):
            with self.subTest(setting=setting[0]):
                previous = self.git(self.work, "config", setting[0], check=False)
                self.git(self.work, "config", *setting)
                completed = self.push(head, extra=extra)
                self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
                self.assertEqual(self.fleet.record("alpha")["reason"], "push-destination-helper")
                self.assertFalse((self.base / "ran").exists())
                if previous:
                    self.git(self.work, "config", setting[0], previous)
                else:
                    self.git(self.work, "config", "--unset", setting[0])
        self.assertEqual(self.remote_refs(), [])

    def supervisor(self, destination=None):
        supervisor = fleet_job.Supervisor({
            "root": str(self.fleet.root), "timeout": None, "remote": "origin", "cwd": str(self.work), "env": {},
            "record": {"officer": "alpha", "branch": "feature", "head": "a" * 40, "repository": "demo",
                       "job": "20261221T000000Z-0000abcd", "log": str(self.base / "job.log")}})
        if destination is not None:
            supervisor.adopt(destination)
        return supervisor

    def test_plain_http_is_refused_whatever_the_protocol_configuration_allows(self):
        head = self.commit("one")
        self.git(self.work, "config", "protocol.http.allow", "always")
        self.git(self.work, "remote", "set-url", "origin", "http://127.0.0.1:9/demo.git")
        for inherited in ({}, {"GIT_ALLOW_PROTOCOL": "http:https"}):
            with self.subTest(inherited=inherited):
                completed = self.push(head, extra=inherited)
                self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
                self.assertEqual(self.fleet.record("alpha")["reason"], "push-destination-transport")
        # Every git command it runs refuses the transport too, an inherited GIT_ALLOW_PROTOCOL notwithstanding.
        with mock.patch.dict(os.environ, {"GIT_ALLOW_PROTOCOL": "http:https"}):
            refused = self.supervisor().git("ls-remote", "http://127.0.0.1:9/demo.git", check=False)
        self.assertIn(b"transport 'http' not allowed", refused.stderr)

    def test_a_scheme_served_by_a_remote_helper_is_refused_and_the_helper_never_runs(self):
        head = self.commit("one")
        stubs = self.base / "stubs"
        stubs.mkdir()
        (stubs / "git-remote-name").write_text(f'#!/bin/sh\ntouch "{self.base}/ran"\nexit 1\n')
        (stubs / "git-remote-name").chmod(0o755)
        self.git(self.work, "config", "protocol.name.allow", "always")
        self.git(self.work, "remote", "set-url", "origin", "name://example/demo")
        path = {"PATH": f"{stubs}:{os.environ['PATH']}"}
        completed = self.push(head, extra=path)
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        self.assertEqual(self.fleet.record("alpha")["reason"], "push-destination-transport")
        with mock.patch.dict(os.environ, path):
            refused = self.supervisor().git("ls-remote", "name://example/demo", check=False)
        self.assertIn(b"transport 'name' not allowed", refused.stderr)
        self.assertFalse((self.base / "ran").exists())

    def test_a_helper_named_like_an_allowed_transport_is_refused_whatever_git_config_is_pointed_at(self):
        head = self.commit("one")
        stubs = self.base / "stubs"
        stubs.mkdir()
        (stubs / "git-remote-ssh").write_text(f'#!/bin/sh\ntouch "{self.base}/ran"\nexit 1\n')
        (stubs / "git-remote-ssh").chmod(0o755)
        self.git(self.work, "config", "remote.origin.vcs", "ssh")
        empty = self.base / "empty.gitconfig"
        empty.touch()
        path = {"PATH": f"{stubs}:{os.environ['PATH']}"}
        for inherited in ({}, {"GIT_CONFIG": str(empty)}):
            with self.subTest(inherited=inherited):
                completed = self.push(head, extra={**path, **inherited})
                self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
                self.assertEqual(self.fleet.record("alpha")["reason"], "push-destination-helper")
        self.assertFalse((self.base / "ran").exists())
        self.assertEqual(self.remote_refs(), [])

    def test_a_configuration_probe_that_fails_is_refused(self):
        supervisor = self.supervisor()
        real = supervisor.git

        def failing(*args, **options):
            if args[0] == "config":
                return subprocess.CompletedProcess(args, 128, b"", b"fatal: bad config")
            return real(*args, **options)

        supervisor.git = failing
        self.assertEqual(supervisor.push_destination(), (None, "push-config-unreadable"))

    def test_the_checkouts_own_hook_sees_the_callers_allowlist_or_none(self):
        hooks = self.base / "hooks"
        hooks.mkdir()
        (hooks / "pre-push").write_text(
            f'#!/bin/sh\necho "${{GIT_ALLOW_PROTOCOL-unset}}|${{FLEET_JOB_CALLER_ALLOW_PROTOCOL-unset}}" '
            f'>> "{self.base}/seen"\n')
        (hooks / "pre-push").chmod(0o755)
        self.git(self.work, "config", "core.hooksPath", str(hooks))
        for inherited in ({}, {"GIT_ALLOW_PROTOCOL": "file:https:ssh:git"}, {"GIT_ALLOW_PROTOCOL": ""},
                          {"FLEET_JOB_CALLER_ALLOW_PROTOCOL": "file:https:ssh:http"}):
            with self.subTest(inherited=inherited):
                head = self.commit(f"for {inherited}")
                env = {key: value for key, value in self.fleet.env("alpha", extra=inherited).items()
                       if "GIT_ALLOW_PROTOCOL" in inherited or key != "GIT_ALLOW_PROTOCOL"}
                completed = subprocess.run([sys.executable, str(SCRIPT), "push", "--repo", "demo", "--branch",
                                            "feature", "--head", head], env=env, cwd=self.work, capture_output=True,
                                           text=True, timeout=60)
                self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual((self.base / "seen").read_text().splitlines(),
                         ["unset|unset", "file:https:ssh:git|unset", "|unset", "unset|unset"])

    def test_every_git_command_refuses_redirects_for_the_checked_url_too(self):
        # A URL that holds `=`, `"` and `\\`, with URL-specific settings that would beat a general one: the checked
        # URL's own rule, from a private file included by the last -c, outranks them and keeps the URL out of argv.
        url = 'https://example.com/pa"th\\x.git=1'
        self.git(self.work, "config", f"http.{url}.followRedirects", "true")
        self.git(self.work, "config", "http.https://example.com/.followRedirects", "true")
        supervisor = self.supervisor(url)
        self.assertEqual(supervisor.git("config", "--get-urlmatch", "http.followRedirects", url).stdout, b"false\n")
        rules = supervisor.redirect_rules
        self.assertEqual(rules.stat().st_mode & 0o777, 0o600)
        self.assertEqual(rules.parent, (self.base / "job.log").parent)
        with mock.patch.object(fleet_job.subprocess, "run",
                               return_value=subprocess.CompletedProcess([], 0, b"", b"")) as run:
            supervisor.remote_sha()
            supervisor.git("fetch", "--quiet", "--end-of-options", url)
        commands = [(call.args[0], call.kwargs["env"]) for call in run.call_args_list]
        # The push itself, run as the job, with the environment execute() gives it.
        supervisor.remote_sha = lambda: None
        supervisor.snapshot = lambda: (None, "baseline")
        with mock.patch.object(fleet_job.subprocess, "Popen", wraps=subprocess.Popen) as popen:
            supervisor.execute(["true"], {"FLEET_JOB_REFUSED": str(self.base / "refused"),
                                          "FLEET_JOB_CHECK": str(self.base / "check")}, "baseline")
        command = supervisor.push_command(Path("/hooks"))
        commands.append((command[:command.index("push")], popen.call_args.kwargs["env"]))
        self.assertEqual(len(commands), 3)
        for argv, env in commands:
            options = [argv[index + 1] for index, arg in enumerate(argv) if arg == "-c"]
            self.assertEqual(options[-2:], ["http.followRedirects=false", f"include.path={rules}"])
            self.assertFalse([arg for arg in argv if "followRedirects" in arg and "example.com" in arg], argv)
            self.assertEqual(env["GIT_ALLOW_PROTOCOL"], "file:https:ssh")

    def test_the_callers_git_configuration_is_kept_and_cannot_outrank_the_checked_urls_rule(self):
        url = "https://example.com/path.git=1"
        inherited = {"GIT_CONFIG_COUNT": "+1", "GIT_CONFIG_KEY_0": "fixture.kept", "GIT_CONFIG_VALUE_0": "yes",
                     "GIT_CONFIG_PARAMETERS": f"'http.{url}.followredirects'='true' 'fixture.passed'='too'"}
        supervisor = self.supervisor(url)
        with mock.patch.dict(os.environ, inherited):
            effective = supervisor.git("config", "--get-urlmatch", "http.followRedirects", url).stdout
            kept = supervisor.git("config", "--get", "fixture.kept").stdout
            passed = supervisor.git("config", "--get", "fixture.passed").stdout
        self.assertEqual((effective, kept, passed), (b"false\n", b"yes\n", b"too\n"))
        self.assertEqual({key: supervisor.git_environment(inherited)[key] for key in inherited}, inherited)

    def test_a_callers_git_c_options_choose_the_destination_and_the_hooks(self):
        head = self.commit("one")
        elsewhere = self.bare("elsewhere")
        hooks = self.base / "caller-hooks"
        hooks.mkdir()
        (hooks / "pre-push").write_text(f'#!/bin/sh\necho "$2" > "{self.base}/caller-hook"\n')
        (hooks / "pre-push").chmod(0o755)
        caller = {"GIT_CONFIG_PARAMETERS": f"'remote.origin.pushurl'='{elsewhere}' 'core.hooksPath'='{hooks}'"}
        completed = self.push(head, extra=caller)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual((self.head_of(elsewhere), self.remote_head(), self.fleet.record("alpha")["remoteSha"]),
                         (head, None, head))
        self.assertEqual((self.base / "caller-hook").read_text(), f"{elsewhere}\n")

    def test_a_destination_that_also_names_a_remote_is_refused_and_that_remote_never_runs(self):
        head = self.commit("one")
        stubs = self.base / "stubs"
        stubs.mkdir()
        (stubs / "git-remote-ssh").write_text(f'#!/bin/sh\ntouch "{self.base}/ran"\nexit 1\n')
        (stubs / "git-remote-ssh").chmod(0o755)
        path = {"PATH": f"{stubs}:{os.environ['PATH']}"}
        self.bare("relative")
        self.git(self.work, "config", "remote.origin.pushurl", "../relative.git")
        self.git(self.work, "config", "remote.../relative.git.url", "../relative.git")
        self.git(self.work, "config", "remote.../relative.git.vcs", "ssh")
        completed = self.push(head, extra=path)
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        self.assertEqual(self.fleet.record("alpha")["reason"], "push-destination-names-a-remote")
        self.assertFalse((self.base / "ran").exists())
        self.git(self.work, "config", "--remove-section", "remote.../relative.git")
        # Without the colliding remote, the relative path itself is pushed to.
        completed = self.push(head, extra=path)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual(self.head_of(self.base / "relative.git"), head)

    def legacy_release(self, kind):
        """origin pushing to `release.git`, a bare repository in the worktree (ignored) whose feature has a
        commit the checkout has not, and a legacy remote file of that name whose refspec would write a local
        branch; returns the head to push, that commit and the local refs."""
        head = self.commit("one")
        release = self.work / "release.git"
        self.git(self.base, "init", "--quiet", "--bare", str(release))
        with open(self.work / ".git" / "info" / "exclude", "a") as exclude:
            exclude.write("/release.git\n")
        theirs = self.base / "theirs"
        self.git(self.base, "clone", "--quiet", str(release), str(theirs))
        self.git(theirs, "commit", "--quiet", "--allow-empty", "-m", "theirs")
        self.git(theirs, "push", "--quiet", "origin", "HEAD:refs/heads/feature")
        self.git(self.work, "branch", "victim")  # Which the remotes file would force; branches/ would add release.git.
        self.git(self.work, "config", "remote.origin.pushurl", "release.git")
        legacy = self.work / ".git" / kind / "release.git"
        legacy.parent.mkdir(exist_ok=True)
        legacy.write_text("URL: release.git\nPull: +refs/heads/feature:refs/heads/victim\n" if kind == "remotes"
                          else "release.git#feature\n")
        return head, self.git(theirs, "rev-parse", "HEAD"), self.git(self.work, "for-each-ref")

    def test_a_destination_named_by_a_legacy_remote_file_is_refused_before_any_read(self):
        for kind in ("remotes", "branches"):
            with self.subTest(kind=kind):
                self.setUp()
                head, theirs, refs = self.legacy_release(kind)
                completed = self.push(head)
                self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
                self.assertEqual(self.fleet.record("alpha")["reason"], "push-destination-names-a-remote")
                self.assertEqual(self.git(self.work, "for-each-ref"), refs)
                # Nothing was fetched: the release's own commit never reached the checkout.
                self.assertNotEqual(self.git(self.work, "cat-file", "-t", theirs, check=False), "commit")

    def test_the_fallback_fetch_updates_no_local_ref_whatever_the_remote_files_say(self):
        for kind in ("remotes", "branches"):
            with self.subTest(kind=kind):
                self.setUp()
                head, theirs, refs = self.legacy_release(kind)
                # Past the refusal, straight to the read and the fallback fetch of a remote that has moved on.
                supervisor = self.supervisor("release.git")
                supervisor.record["head"] = head
                self.assertEqual(supervisor.remote_check(), 1)
                self.assertEqual(supervisor.record["reason"], "remote-diverged")
                self.assertEqual(self.git(self.work, "cat-file", "-t", theirs), "commit")
                self.assertEqual(self.git(self.work, "for-each-ref"), refs)

    def diverged_remote(self):
        """The remote's feature at a commit the checkout has not, so that remote_check() runs the fallback fetch,
        and a supervisor ready to run it; returns the supervisor and that commit."""
        theirs = self.base / "theirs"
        self.git(self.base, "clone", "--quiet", str(self.remote), str(theirs))
        self.git(theirs, "switch", "--quiet", "-c", "feature")
        self.git(theirs, "commit", "--quiet", "--allow-empty", "-m", "theirs")
        self.git(theirs, "push", "--quiet", "origin", "HEAD:refs/heads/feature")
        supervisor = self.supervisor(str(self.remote))
        supervisor.record["head"] = self.git(self.work, "rev-parse", "HEAD")
        return supervisor, self.git(theirs, "rev-parse", "HEAD")

    def assert_fallback_fetch_ran(self, supervisor, theirs):
        self.assertEqual(supervisor.remote_check(), 1)
        self.assertEqual(supervisor.record["reason"], "remote-diverged")
        self.assertEqual(self.git(self.work, "cat-file", "-t", theirs), "commit")

    def test_the_fallback_fetch_fetches_no_submodule(self):
        library = self.bare("library")
        published = self.base / "library"
        self.git(self.base, "clone", "--quiet", str(library), str(published))
        self.git(published, "commit", "--quiet", "--allow-empty", "-m", "published")
        self.git(published, "push", "--quiet", "origin", "HEAD:refs/heads/main")
        self.git(self.work, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", str(library), "library")
        self.commit("library")
        # The submodule's own fetch would force its victim branch to the library's newer main.
        sub = self.work / "library"
        self.git(sub, "branch", "victim")
        self.git(sub, "config", "remote.origin.fetch", "+refs/heads/main:refs/heads/victim")
        self.git(published, "commit", "--quiet", "--allow-empty", "-m", "newer")
        self.git(published, "push", "--quiet", "origin", "HEAD:refs/heads/main")
        self.git(self.work, "config", "fetch.recurseSubmodules", "true")
        supervisor, theirs = self.diverged_remote()
        refs, sub_refs = self.git(self.work, "for-each-ref"), self.git(sub, "for-each-ref")
        self.assert_fallback_fetch_ran(supervisor, theirs)
        self.assertEqual((self.git(self.work, "for-each-ref"), self.git(sub, "for-each-ref")), (refs, sub_refs))

    def test_the_fallback_fetch_leaves_fetch_head_alone(self):
        self.commit("one")
        fetch_head = self.work / ".git" / "FETCH_HEAD"
        fetch_head.write_text(f"{'b' * 40}\t\tbranch 'main' of example\n")
        supervisor, theirs = self.diverged_remote()
        self.assert_fallback_fetch_ran(supervisor, theirs)
        self.assertEqual(fetch_head.read_text(), f"{'b' * 40}\t\tbranch 'main' of example\n")

    def test_a_relative_push_url_is_read_as_written_not_by_a_rewritable_absolute_form(self):
        head = self.commit("one")
        release, mirror = self.bare("release"), self.bare("mirror")
        self.git(self.work, "push", "--quiet", str(mirror), f"{head}:refs/heads/feature")
        self.git(self.work, "config", "remote.origin.pushurl", "../release.git")
        # A rule for the absolute form only: a read by that form would find the head on the mirror and skip.
        self.git(self.work, "config", f"url.{mirror}.insteadOf", f"{self.work}/../release.git")
        completed = self.push(head)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"], record["remoteSha"]), ("finished", None, head))
        self.assertEqual(self.head_of(release), head)

    def test_a_home_relative_push_url_is_read_and_pushed_in_one_place(self):
        head = self.commit("one")
        # HOME is the officer's test home (Fleet.env), where git expands `~` for the reads and the push alike.
        release = self.base / "home-alpha" / "release.git"
        self.git(self.base, "init", "--quiet", "--bare", str(release))
        self.git(self.work, "config", "remote.origin.pushurl", "~/release.git")
        first = self.push(head)
        self.assertEqual(first.returncode, 0, first.stdout + first.stderr)
        self.assertEqual(self.head_of(release), head)
        # The read finds the head where the push put it.
        again = self.push(head)
        self.assertEqual(again.returncode, 0, again.stdout + again.stderr)
        states = sorted((record["state"], record["reason"]) for record in self.fleet.records("alpha"))
        self.assertEqual(states, [("finished", None), ("skipped", "already-landed")])

    def test_a_url_that_is_not_utf8_gets_its_redirect_rule(self):
        raw = b"https://example.com/caf\xe9.git"
        url = os.fsdecode(raw)
        subprocess.run(["git", "config", b"http." + raw + b".followRedirects", "true"], cwd=self.work, check=True,
                       env={**os.environ, "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1"})
        supervisor = self.supervisor(url)
        self.assertEqual(supervisor.redirect_rules.read_bytes(),
                         b'[http "' + raw + b'"]\n\tfollowRedirects = false\n')
        self.assertEqual(supervisor.git("config", "--get-urlmatch", "http.followRedirects", url).stdout, b"false\n")

    def test_only_a_leading_helper_prefix_counts_as_a_remote_helper(self):
        for url, expected in (("ssh://[2001:db8::1]/repo.git", "ssh"), ("/srv/repos/a::b.git", "file"),
                              ("git@github.com:example/demo.git", "ssh"), ("../demo.git", "file"),
                              ("git+ssh://example.com/demo.git", "ssh"), ("ssh+git://example.com/demo.git", "ssh"),
                              ("file:///srv/demo.git", "file"), ("https://github.com/example/demo.git", "https"),
                              ("fake::https://github.com/example/demo.git", None), ("http://example.com/x", None),
                              ("git://example.com/x", None), ("name://example/demo", None)):
            with self.subTest(url=url):
                self.assertEqual(fleet_job.transport(url), expected)
        self.git(self.work, "remote", "set-url", "origin", "ssh://[2001:db8::1]/repo.git")
        self.assertEqual(self.supervisor().push_destination(), ("ssh://[2001:db8::1]/repo.git", None))
        self.git(self.work, "remote", "set-url", "origin", "fake::https://github.com/example/demo.git")
        self.assertEqual(self.supervisor().push_destination(), (None, "push-destination-helper"))
        head = self.commit("one")
        colons = self.bare("a::b")
        self.git(self.work, "remote", "set-url", "origin", str(colons))
        completed = self.push(head)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertEqual(self.head_of(colons), head)

    def test_a_branch_or_tag_named_after_the_head_does_not_change_what_is_pushed(self):
        for kind in ("branch", "tag"):
            with self.subTest(kind=kind):
                other = self.commit(f"other for {kind}")
                head = self.commit(f"head for {kind}")
                # A ref of the head's full name at another commit, which a bare SHA source would publish.
                self.git(self.work, kind, head, other)
                completed = self.push(head)
                self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
                [record] = [record for record in self.fleet.records("alpha") if record["head"] == head]
                self.assertEqual((record["state"], record["remoteSha"]), ("finished", head))
                self.assertEqual(self.remote_head(), head)

    def test_an_option_like_remote_is_refused(self):
        head = self.commit("one")
        for remote in ("--upload-pack=touch pwned", "-x", "origin;id", ""):
            with self.subTest(remote=remote):
                completed = self.push(head, f"--remote={remote}")
                self.assertEqual(completed.returncode, 2, completed.stdout + completed.stderr)
                self.assertIn("invalid remote name", completed.stderr)
        self.assertEqual(self.fleet.records("alpha"), [])
        self.assertFalse((self.work / "pwned").exists())

    def test_a_push_lands_and_records_the_remote_sha(self):
        head = self.commit("one")
        completed = self.push(head)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["label"], record["remoteSha"], record["head"]),
                         ("finished", "push:demo", head, head))
        self.assertEqual(self.remote_head(), head)

    def test_a_retry_skips_a_head_that_already_landed(self):
        head = self.commit("one")
        self.git(self.work, "push", "--quiet", "origin", "feature")
        completed = self.push(head)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"], record["remoteSha"]), ("skipped", "already-landed", head))
        self.assertNotIn("startedAt", record)

    def test_a_push_is_refused_when_the_remote_has_diverged(self):
        self.commit("base")
        self.git(self.work, "push", "--quiet", "origin", "feature")
        other = self.base / "other"
        self.git(self.base, "clone", "--quiet", "--branch", "feature", str(self.remote), str(other))
        self.git(other, "commit", "--quiet", "--allow-empty", "-m", "elsewhere")
        self.git(other, "push", "--quiet", "origin", "feature")
        moved = self.remote_head()
        head = self.commit("here")
        completed = self.push(head)
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        record = self.fleet.record("alpha")
        self.assertEqual((record["state"], record["reason"], record["remoteSha"]),
                         ("refused", "remote-diverged", moved))
        self.assertEqual(self.remote_head(), moved)

    def test_a_push_needs_the_branch_checked_out_at_its_head(self):
        head = self.commit("one")
        self.commit("two")
        completed = self.push(head)
        self.assertEqual(completed.returncode, 1, completed.stdout + completed.stderr)
        self.assertEqual(self.fleet.record("alpha")["reason"], "checkout-mismatch")
        self.assertIsNone(self.remote_head())


if __name__ == "__main__":
    unittest.main()
