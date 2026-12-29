"""Git and repository trust using local source inventory fixtures."""

import contextlib
import json
import os
import pwd
import subprocess
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))

import engineer_git as git_reader  # noqa: E402
import engineer_inventory as inv  # noqa: E402
import engineer_trust as trust  # noqa: E402
import fleet_sections  # noqa: E402
from engineer_inventory_fixture import InventoryTestCase, MAIN, Runner, git, head, inventory  # noqa: E402


def append(path, text):
    with open(path, "a", encoding="utf-8") as file:
        file.write(text)


GATEWAY_UNIT_NAME = "subspace-fleet-gateway.service"


class InventoryGitTests(InventoryTestCase):
    def test_payload_tree_requires_matching_commit_and_tree_objects(self):
        remote, commit = self.fx.subspace_oss, self.fx.u2
        root = git("rev-parse", f"{commit}^{{tree}}", cwd=remote)
        subtree = git("rev-parse", f"{commit}:subspace-irc", cwd=remote)
        for damaged in (commit, root, subtree, None):
            with self.subTest(damaged=damaged):
                def objects(*args, binary=False):
                    result = git_reader.git(Runner(), remote, *args, binary=binary)
                    if binary and args[-1] == damaged:
                        # Same size and a valid-looking header are not evidence of the requested object.
                        return result._replace(stdout=result.stdout[:-1] + bytes([result.stdout[-1] ^ 1]))
                    return result

                actual = git_reader.subtree_id(objects, commit, "subspace-irc", check=fleet_sections.canonical_irc_tree)
                self.assertEqual(actual, subtree if damaged is None else None)

    def test_payload_tree_rejects_symlinks_and_gitlinks(self):
        remote = self.fx.subspace_oss
        blob = git("hash-object", "-w", "--stdin", input="compose.yaml", cwd=remote)
        for entry in (f"120000 blob {blob}\tlink\n", f"160000 commit {self.fx.u1}\tmodule\n"):
            with self.subTest(entry=entry):
                subtree = git("mktree", cwd=remote, input=entry)
                root = git("mktree", cwd=remote, input=f"040000 tree {subtree}\tsubspace-irc\n")
                commit = git("commit-tree", root, "-m", "Fixture", cwd=remote)
                self.assertIsNone(git_reader.read_subtree(remote, self.fx.owners, Runner(), commit, "subspace-irc",
                                                          check=fleet_sections.canonical_irc_tree))

    def test_payload_tree_requires_compose_and_canonical_order(self):
        remote = self.fx.subspace_oss
        blob = git("hash-object", "-w", "--stdin", input="services: {}\n", cwd=remote)
        raw = {name: f"100644 {name}\0".encode() + bytes.fromhex(blob) for name in ("compose.yaml", "z-last")}
        unsorted = subprocess.run(["git", "hash-object", "-t", "tree", "--literally", "-w", "--stdin"], cwd=remote,
                                  input=raw["z-last"] + raw["compose.yaml"], capture_output=True, check=True)
        for name, subtree in (("no compose.yaml", git("mktree", cwd=remote, input=f"100644 blob {blob}\tother\n")),
                              ("unsorted", unsorted.stdout.decode().strip())):
            with self.subTest(name):
                root = git("mktree", cwd=remote, input=f"040000 tree {subtree}\tsubspace-irc\n")
                commit = git("commit-tree", root, "-m", "Fixture", cwd=remote)
                self.assertIsNone(git_reader.read_subtree(remote, self.fx.owners, Runner(), commit, "subspace-irc",
                                                          check=fleet_sections.canonical_irc_tree))

    def test_head_is_read_without_git_from_loose_and_packed_refs(self):
        fx = self.fx
        work = fx.root / "work"
        git("clone", "--quiet", str(fx.subspace_oss), str(work))
        git("remote", "remove", "origin", cwd=work)
        self.assertEqual(head(work).commit, fx.u2)
        git("pack-refs", "--all", cwd=work)
        self.assertFalse((work / ".git/refs/heads/main").exists())
        self.assertEqual(head(work), git_reader.Head(fx.u2, False, None))
        (work / ".git/HEAD").write_text("ref: refs/../../escape\n")
        snapshot = git_reader.read_repository(work, inv.trusted_uids(), Runner(), certify=False)
        self.assertEqual(snapshot.head.why, "HEAD names no commit")
        self.assertTrue(snapshot.worktree, "an unreadable ref does not turn a checkout into a bare repository")

    def test_repositories_others_can_change_are_never_read(self):
        fx = self.fx
        directory = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        runner = Runner(self.fx.started({"subspace-fleet-gateway.service": fx.gateway(fx.st2)}))
        config = fx.config(units=list(runner.units), fleet=fx.fleet({"stargate": {"ref": fx.st2}}))
        cases = [("group and others can write it", directory, 0o777, None, "writable by its group or by others"),
                 ("its group can write a parent", directory.parent, 0o775, None, "writable by its group or by others"),
                 ("its group can write its objects", directory / ".git/objects", 0o775, None, "writable")]
        cases.append(("an untrusted account owns it", directory, 0o755, ["root"], "not a trusted account"))
        nobody = pwd.getpwnam("nobody").pw_uid
        # Root and this account are always trusted: as root, nobody owns the fixture; otherwise this run poses as
        # nobody, so the fixture's real owner is the untrusted account.
        pose = patch("engineer_trust.os.geteuid", return_value=nobody)
        for label, path, mode, owners, reason in cases:
            with self.subTest(label):
                original = path.stat().st_mode & 0o777
                try:
                    path.chmod(mode)
                    if owners and os.geteuid() == 0:
                        os.chown(path, nobody, -1)  # as root, a fixture account pwd resolves owns it
                    runner.calls.clear()
                    with pose if owners and os.geteuid() != 0 else contextlib.nullcontext():
                        result = inventory({**config, "trustedOwners": owners}, runner, fetch_upstream=False)
                finally:
                    path.chmod(original)
                    if os.geteuid() == 0:
                        os.chown(path, 0, -1)
                stargate = result["components"]["stargate"]
                # Changeable by others only since its launch: the root-owned launch record still attributes what
                # runs, and the checkout's trust and refused read now are diagnostics.
                installer = path in (directory, directory.parent) and not owners
                # The roster has the installer's trust policy, not the policy for other input files. Posing as
                # nobody refuses the fixture's fleet.json, but not its installer-owned roster or launch proof.
                self.assertEqual(stargate["status"], "unknown" if owners and os.geteuid() != 0 else "match")
                self.assertEqual([seen["commit"] for seen in stargate["observations"]], [fx.st2])
                prefix = "the installer alone does not own" if installer else "refused"
                self.assertTrue(any(prefix in line and reason in line for line in stargate["evidence"]), stargate)
                self.assertNotIn(str(directory), runner.git_paths())
        worktree = fx.root / "linked"
        worktree.mkdir()
        (worktree / ".git").write_text(f"gitdir: {directory}/.git\n")
        self.assertIn("linked worktree", head(worktree).why)
        (directory / ".git/commondir").write_text(f"{fx.stargate_oss}\n")
        self.assertIn("has a commondir", head(directory).why)
        (directory / ".git/commondir").unlink()
        self.assertEqual(head(directory), git_reader.Head(fx.st2, False, None))

    def test_untrusted_inputs_count_as_absent(self):
        fx = self.fx
        repo = fx.deployment({"stargate": {"repository": "oss/stargate", "commit": fx.st1}})
        fleet = fx.fleet({"stargate": {"ref": fx.st2}})
        (fx.inputs / "answers.json").write_text(json.dumps({"stargateRef": fx.st2}))
        repo.chmod(0o775)
        fleet.chmod(0o666)
        fx.inputs.chmod(0o777)
        result = inventory(fx.config(deployment=repo, fleet=fleet), Runner(), fetch_upstream=False)
        stargate = result["components"]["stargate"]
        self.assertIsNone(stargate["desiredPin"], "no refused input may pin anything")
        evidence = " ".join(result["evidence"])
        for refused in (f"deployment repository {repo}: refused", f"installed fleet.json {fleet} refused",
                        "setup answers", "writable by its group or by others"):
            self.assertIn(refused, evidence)
        self.assertIsNone(result["deploymentRepository"]["head"])

    def filtered_checkout(self, name):
        """A checkout whose files all pass through clean filter x, with a.txt's timestamps changed but not its
        content, so that Git hashes it again, through the filter, if the filter is defined. Returns (checkout,
        commit, marker), where marker appears if the filter ever runs."""
        work = self.fx.root / name
        work.mkdir()
        (work / "a.txt").write_text("text\n")
        (work / ".gitattributes").write_text("* filter=x\n")
        git("init", "--quiet", str(work))
        git("add", ".", cwd=work)
        git("commit", "--quiet", "-m", "filtered", cwd=work)
        os.utime(work / "a.txt", (1_000_000_000, 1_000_000_000))
        marker = self.fx.root / f"{name}.ran"
        return work, git("rev-parse", "HEAD", cwd=work), marker

    def filter_config(self, marker):
        return f'[filter "x"]\n\tclean = touch {marker}; cat\n'

    def test_a_checkouts_config_never_runs_a_program(self):
        fx = self.fx
        for label in ("config", "include.path", "config.worktree", "commondir"):
            with self.subTest(label):
                work, commit, marker = self.filtered_checkout(label.replace(".", "-"))
                dotgit = work / ".git"
                elsewhere = fx.root / f"{label}.config"
                elsewhere.write_text(self.filter_config(marker))
                if label == "config":
                    append(dotgit / "config", self.filter_config(marker))
                elif label == "include.path":
                    git("config", "include.path", str(elsewhere), cwd=work)
                elif label == "config.worktree":
                    git("config", "extensions.worktreeConfig", "true", cwd=work)
                    (dotgit / "config.worktree").write_text(self.filter_config(marker))
                else:
                    common = fx.root / "common.git"
                    git("clone", "--quiet", "--bare", str(work), str(common))
                    append(common / "config", self.filter_config(marker))
                    (dotgit / "commondir").write_text(f"{common}\n")
                # Git on the checkout itself runs the owner's filter as whoever runs it: a refresh hashes the
                # stat-dirty file through it.
                git("--git-dir", str(dotgit), "--work-tree", str(work), "update-index", "-q", "--refresh")
                self.assertTrue(marker.exists(), "the fixture's filter runs without isolation")
                marker.unlink()
                os.utime(work / "a.txt", (1_000_000_001, 1_000_000_001))
                runner = Runner()
                if label == "commondir":
                    self.assertIn("commondir", head(work, runner).why)
                    # Even past that refusal, Git through the scratch repository never reads the common config.
                    with patch.object(git_reader, "locate", return_value=(dotgit, work, None)):
                        self.assertEqual(head(work, runner), git_reader.Head(commit, False, None))
                else:
                    self.assertEqual(head(work, runner), git_reader.Head(commit, False, None))
                self.assertFalse(marker.exists(), "the Engineer ran the checkout owner's filter")
                self.assertFalse([call for call in runner.calls if f"--git-dir={dotgit}" in call])

    def test_a_config_swapped_between_git_calls_runs_nothing(self):
        work, commit, marker = self.filtered_checkout("swapped")
        other = git("commit-tree", "-m", "other", f"{commit}^{{tree}}", cwd=work)
        swap = self.filter_config(marker)

        class Swapper(Runner):
            def __call__(self, args, env=None, timeout=120, binary=False, umask=-1, *, grouped=False):
                if "init" in args:  # after HEAD was read, before diff-index
                    append(work / ".git/config", swap)
                    (work / ".git/HEAD").write_text(f"{other}\n")
                return super().__call__(args, env, timeout, binary, umask, grouped=grouped)

        runner = Swapper()
        self.assertEqual(head(work, runner).commit, commit)
        self.assertFalse(marker.exists(), "the swapped-in filter ran")
        listed, = [call for call in runner.calls if "--full-tree" in call]
        self.assertEqual(listed[-1], commit,
                         "the work tree is compared with the commit read, not HEAD")

    def test_no_git_runs_inside_a_submodule(self):
        fx = self.fx
        work, commit, marker = self.filtered_checkout("super")
        sub, sub_commit, _ = self.filtered_checkout("sub")
        os.utime(sub / "a.txt", None)
        sub.rename(work / "sub")
        append(work / "sub/.git/config", self.filter_config(marker))
        os.utime(work / "a.txt", None)
        git("update-index", "--add", "--cacheinfo", f"160000,{sub_commit},sub", cwd=work)
        git("commit", "--quiet", "-m", "gitlink", cwd=work)
        os.utime(work / "sub/a.txt", (1_000_000_000, 1_000_000_000))
        with self.assertRaises(subprocess.CalledProcessError):
            git("--git-dir", str(work / ".git"), "--work-tree", str(work), "diff-index", "--quiet", "HEAD")
        self.assertTrue(marker.exists(), "without --ignore-submodules Git runs in the submodule")
        marker.unlink()
        os.utime(work / "sub/a.txt", (1_000_000_001, 1_000_000_001))
        runner = Runner()
        seen = head(work, runner)
        self.assertEqual((seen.commit, seen.local_changes), (git("rev-parse", "HEAD", cwd=work), False))
        self.assertFalse(marker.exists(), "Git ran inside the submodule")
        self.assertNotIn(str(work / "sub"), runner.git_paths())
        self.assertTrue(fx.root.exists())

    def test_a_checkouts_own_chmod_is_not_a_local_change_and_its_index_is_never_written(self):
        fx = self.fx
        directory = fx.checkout("stargate", fx.stargate_oss, fx.st2)  # chmod -R a+rX after checkout, as installed
        index = (directory / ".git/index").read_bytes()
        runner = Runner()
        self.assertEqual(head(directory, runner), git_reader.Head(fx.st2, False, None))
        self.assertFalse([call for call in runner.calls if "update-index" in call or "read-tree" in call])
        self.assertEqual((directory / ".git/index").read_bytes(), index, "the owner's index is never written")
        (directory / MAIN).write_text("changed on the VM\n")
        self.assertEqual(head(directory), git_reader.Head(fx.st2, True, None))
        self.assertEqual((directory / ".git/index").read_bytes(), index)

    def test_flags_in_the_owners_index_never_hide_an_edit(self):
        fx = self.fx
        repo = fx.deployment({"stargate": {"repository": "oss/stargate", "commit": fx.st2}})
        (repo / "notes.txt").write_text("deployment notes\n")
        git("add", "notes.txt", cwd=repo)
        git("commit", "--quiet", "-m", "add notes", cwd=repo)
        config = fx.config(deployment=repo)
        self.assertIs(inventory(config, Runner(), fetch_upstream=False)["deploymentRepository"]["localChanges"], False)
        for flag, name in (("--assume-unchanged", "pins.json"), ("--skip-worktree", "notes.txt")):
            with self.subTest(flag=flag):
                original = (repo / name).read_text()
                git("update-index", flag, name, cwd=repo)
                (repo / name).write_text(original + " ")
                self.assertEqual(git("status", "--porcelain", cwd=repo), "", "Git itself trusts the flag")
                result = inventory(config, Runner(), fetch_upstream=False)
                self.assertIs(result["deploymentRepository"]["localChanges"], True)
                (repo / name).write_text(original)
                git("update-index", flag.replace("--", "--no-"), name, cwd=repo)

    def test_the_owners_index_is_never_read(self):
        fx = self.fx
        directory = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        index = directory / ".git/index"
        original = index.read_bytes()
        for label, damage in (("garbage", lambda: index.write_bytes(b"not an index")), ("unreadable",
                                                                                       lambda: index.chmod(0o000))):
            with self.subTest(label):
                damage()
                try:
                    self.assertEqual(head(directory), git_reader.Head(fx.st2, False, None))
                    (directory / MAIN).write_text("changed on the VM\n")
                    self.assertEqual(head(directory), git_reader.Head(fx.st2, True, None))
                finally:
                    index.chmod(0o644)
                    index.write_bytes(original)
                    (directory / MAIN).write_text("two\n")

    def test_a_repository_that_changes_between_reads_is_read_at_the_head_first_seen(self):
        fx = self.fx
        repo = fx.deployment({"stargate": {"repository": "oss/stargate", "commit": fx.st1}})
        first = git("rev-parse", "HEAD", cwd=repo)
        runner = Runner()

        def move_the_pin_once_head_is_read(args, *rest, **options):
            if "cat-file" in args and "-t" in args and git("rev-parse", "HEAD", cwd=repo) == first:
                (repo / "pins.json").write_text(json.dumps({"stargate": {"repository": "oss/stargate",
                                                                         "commit": fx.st2}}))
                git("commit", "--quiet", "-am", "move the pin", cwd=repo)
            return runner(args, *rest, **options)
        seen = git_reader.read_repository(repo, inv.trusted_uids(), move_the_pin_once_head_is_read, ("pins.json",),
                                         certify=False)
        self.assertNotEqual(git("rev-parse", "HEAD", cwd=repo), first, "the pin moved during the read")
        self.assertEqual(seen.head.commit, first)
        text, why = seen.blobs["pins.json"]
        self.assertIsNone(why)
        self.assertEqual(json.loads(text)["stargate"]["commit"], fx.st1)

    def test_a_repository_under_an_unreadable_directory_cannot_be_inspected(self):
        fx = self.fx
        directory = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        fx.src.chmod(0o000)
        try:
            seen = head(directory)
        finally:
            fx.src.chmod(0o755)
        self.assertEqual((seen.commit, seen.local_changes), (None, None))
        self.assertIn("cannot be inspected: Permission denied", seen.why)

    def test_a_repository_with_alternates_is_never_read(self):
        """Git would open each store alternates names by path, which the walk never approved: a trusted store, one
        with a trailing space that names another directory, or a relative one."""
        fx = self.fx
        directory = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        alternates = directory / ".git/objects/info/alternates"
        alternates.parent.mkdir(exist_ok=True)
        shared = fx.root / "shared-objects"
        shared.mkdir()
        (fx.root / "shared-objects ").mkdir(mode=0o777)
        for text in (f"{shared}\n", f"{shared} \n", "../../elsewhere/objects\n"):
            with self.subTest(text=text):
                alternates.write_text(text)
                seen = head(directory)
                self.assertEqual((seen.commit, seen.local_changes), (None, None))
                self.assertIn("names other object stores, which are not read", seen.why)
        alternates.unlink()
        self.assertEqual(head(directory), git_reader.Head(fx.st2, False, None))
        alternates.write_text(f"{shared}\n")  # Before the launch, which cannot measure it either.
        runner = Runner(self.fx.started({"subspace-fleet-gateway.service": fx.gateway(fx.st2)}))
        stargate = inventory(fx.config(units=list(runner.units), fleet=fx.fleet({"stargate": {"ref": fx.st2}})),
                             runner, fetch_upstream=False)["components"]["stargate"]
        self.assertEqual(stargate["status"], "unknown")

    def test_oversized_head_and_pins_are_never_read(self):
        fx = self.fx
        work = fx.root / "work"
        git("clone", "--quiet", str(fx.subspace_oss), str(work))
        (work / ".git/HEAD").write_text("ref: refs/heads/main\n" + " " * trust.MAX_LINE_FILE)
        self.assertEqual(head(work).why, f"{work}/.git/HEAD is larger than {trust.MAX_LINE_FILE} bytes")
        repo = fx.deployment("{}" + " " * git_reader.MAX_BLOB)
        runner = Runner()
        result = inventory(fx.config(deployment=repo), runner, fetch_upstream=False)
        commit = git("rev-parse", "HEAD", cwd=repo)
        self.assertIn(f"deployment repository {repo}: pins.json at {commit[:12]} is larger than {git_reader.MAX_BLOB} "
                      "bytes", result["evidence"])
        self.assertIn("unknown: deployment repository pins.json is unknown",
                      result["components"]["stargate"]["evidence"])
        self.assertFalse([call for call in runner.calls if call[-2:-1] == ["blob"]], "the blob itself is never read")
        self.assertFalse([call for call in runner.calls if "cat-file" in call and "-t" not in call],
                         "only HEAD's object type is checked; ls-tree -l gives the blob size")

    def test_what_git_reads_under_objects_must_be_trusted(self):
        fx = self.fx
        directory = fx.root / "work"  # a full clone: a shallow one has no commit-graph
        git("clone", "--quiet", "--no-local", str(fx.subspace_oss), str(directory))
        git("gc", "--quiet", cwd=directory)
        git("commit-graph", "write", "--reachable", cwd=directory)
        objects = directory / ".git/objects"
        self.assertEqual(head(directory), git_reader.Head(fx.u2, False, None))
        pack = next((objects / "pack").glob("*.pack"))
        loose = objects / "ab"
        loose.mkdir(exist_ok=True)
        graph = next(path for path in (objects / "info").rglob("*graph*") if path.is_file())
        for path in (objects / "pack", objects / "info", pack, graph, loose):
            with self.subTest(path=path.relative_to(objects)):
                original = path.stat().st_mode & 0o777
                try:
                    path.chmod(original | 0o020)
                    seen = head(directory)
                finally:
                    path.chmod(original)
                self.assertEqual(seen.commit, None)
                self.assertIn(f"{path} is writable by its group or by others", seen.why)
        loose.rmdir()
        loose.symlink_to(objects / "pack")
        self.assertIn(f"{loose} is a symbolic link", head(directory).why)

    def test_a_failed_scratch_repository_leaves_the_head_unknown(self):
        fx = self.fx
        directory = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        runner = Runner()

        def failing_init(args, env=None, timeout=120, binary=False, umask=-1, *, grouped=False):
            if "init" in args:
                return git_reader.Result(128, "", "fatal: cannot mkdir: No space left on device\n")
            return runner(args, env, timeout, binary, umask, grouped=grouped)

        self.assertEqual(head(directory, failing_init), git_reader.Head(
            None, None, "cannot run Git on it: Git exit 128"))
        self.assertEqual([call for call in runner.calls if call[:1] == ["git"]], [], "no other Git runs")

    def test_a_file_is_read_only_through_real_directories(self):
        fx = self.fx
        real = fx.root / "real"
        real.mkdir()
        (real / "fleet.json").write_text("{}")
        (fx.root / "linked").symlink_to(real)
        self.assertEqual(trust.read_trusted(real / "fleet.json", inv.trusted_uids()), ("{}", None))
        self.assertEqual(trust.read_trusted(fx.root / "linked/fleet.json", inv.trusted_uids()),
                         (None, f"{fx.root / 'linked'} is a symbolic link or not a directory"))
        self.assertEqual(trust.read_trusted(real / "absent.json", inv.trusted_uids()), (None, None))
        self.assertEqual(trust.read_trusted(fx.root / "absent/fleet.json", inv.trusted_uids()), (None, None))

    def test_run_reports_os_errors(self):
        with patch.object(git_reader.subprocess, "run", side_effect=PermissionError(13, "Permission denied")):
            result = git_reader.run(["fixture"])
        self.assertFalse(result.ok)
        self.assertEqual(result.stderr, "could not run fixture: Permission denied")


    def test_a_launch_measures_its_checkout_and_bun_without_the_index(self):
        fx = self.fx
        checkout = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        bun = fx.app / fleet_sections.GATEWAY_BUN

        def measure(path=str(checkout), invocation="a" * 32):
            return fleet_sections.measure_launch(path, invocation, fx.app, git_reader.run, fx.owners)

        self.assertEqual(measure(), fleet_sections.Launch("a" * 32, str(checkout), fx.st2, True,
                                                          fleet_sections.identity(os.stat(bun))))
        record = fleet_sections.encode_launch(measure())
        self.assertEqual(fleet_sections.decode_launch(record), measure())
        self.assertEqual(json.loads(record)["executable"], list(fleet_sections.identity(os.stat(bun))))
        git("update-index", "--assume-unchanged", MAIN, cwd=checkout)
        index = (checkout / ".git/index").read_bytes()
        (checkout / MAIN).write_text("edited before launch\n")
        self.assertEqual(git("status", "--porcelain", cwd=checkout), "", "the index hides the edit")
        self.assertIs(measure().clean, False)
        self.assertEqual((checkout / ".git/index").read_bytes(), index, "the checkout's index is never written")
        for args, why in (((str(fx.root),), "installer's Stargate checkout"), ((str(checkout), ""), "INVOCATION_ID")):
            with self.subTest(args=args), self.assertRaisesRegex(fleet_sections.Invalid, why):
                measure(*args)

    def test_only_a_checkout_and_bun_the_installer_alone_can_change_are_certified(self):
        fx = self.fx
        checkout = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        bun = fx.app / fleet_sections.GATEWAY_BUN
        tracked = checkout / MAIN

        def measure():
            return fleet_sections.measure_launch(str(checkout), "a" * 32, fx.app, git_reader.run)

        # On the descriptors the comparison walks and hashes: a tracked file, a directory on the way to it, the
        # work tree itself, then the Bun.
        for path, mode, why in ((tracked, 0o664, "cannot be certified"), (tracked.parent, 0o775, "cannot be certified"),
                                (checkout, 0o777, "HEAD is unknown"), (bun, 0o775, "Bun cannot be certified")):
            with self.subTest(path=path):
                original = path.stat().st_mode & 0o777
                path.chmod(mode)
                try:
                    with self.assertRaisesRegex(fleet_sections.Invalid, f"{why}.*writable by its group or by others"):
                        measure()
                finally:
                    path.chmod(original)
        self.assertTrue(measure().clean)
        with patch.object(trust.os, "geteuid", return_value=pwd.getpwnam("nobody").pw_uid), \
                self.assertRaisesRegex(fleet_sections.Invalid, "not a trusted account"):
            fleet_sections.measure_launch(str(checkout), "a" * 32, fx.app, git_reader.run, frozenset({0}))

    def test_a_launch_needs_a_known_head_at_its_path_and_known_changes(self):
        fx = self.fx
        checkout = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        launch = fleet_sections.launch_record(GATEWAY_UNIT_NAME)
        self.assertIsNone(fx.launch(GATEWAY_UNIT_NAME, checkout))
        with patch.object(git_reader, "worktree_blob", side_effect=PermissionError(13, "Permission denied")):
            self.assertEqual(str(fx.launch(GATEWAY_UNIT_NAME, checkout)), "The gateway checkout cannot be certified: "
                             "local changes unknown: Permission denied.")
        (checkout / ".git/HEAD").write_text("ref: refs/heads/absent\n")
        self.assertRegex(str(fx.launch(GATEWAY_UNIT_NAME, checkout)), "HEAD is unknown: .*names no commit")
        (checkout / ".git/HEAD").write_text(f"{fx.st2}\n")
        git("fetch", "--quiet", "--depth=1", str(fx.stargate_oss), fx.st1, cwd=checkout)
        git("checkout", "--quiet", "--detach", "FETCH_HEAD", cwd=checkout)
        self.assertEqual(str(fx.launch(GATEWAY_UNIT_NAME, checkout)), "The gateway checkout's HEAD does not match its "
                         "path.")
        self.assertTrue(launch.exists(), "the fixture writes nothing for a refused launch; runtime removes the old one")

    def commit_tree(self, change):
        """A Stargate commit with change(work) applied to st2's tree, pushed to a branch of its own; its SHA."""
        work = Path(tempfile.mkdtemp(dir=self.fx.root))
        git("clone", "--quiet", str(self.fx.stargate_oss), str(work))
        git("checkout", "--quiet", "--detach", self.fx.st2, cwd=work)
        change(work)
        git("commit", "--quiet", "-m", "fixture tree", cwd=work)
        git("push", "--quiet", "origin", f"HEAD:refs/heads/fixture-{work.name}", cwd=work)
        return git("rev-parse", "HEAD", cwd=work)

    def test_a_launch_certifies_only_what_bun_can_load_from_files_it_verified(self):
        fx = self.fx

        def links(*pairs):
            def change(work):
                for name, target in pairs:
                    (work / name).symlink_to(target)
                    git("add", name, cwd=work)
            return change

        inside = self.commit_tree(links(("src/alias.ts", "main.ts"), ("alias.ts", "src/main.ts")))
        checkout = fx.checkout("stargate", fx.stargate_oss, inside)
        self.assertIsNone(fx.launch(GATEWAY_UNIT_NAME, checkout), "a link to a file the pass verified")
        # Leading .. parts that stay in the work tree resolve as they read.
        self.assertIsNone(fx.launch(GATEWAY_UNIT_NAME, fx.checkout(
            "stargate", fx.stargate_oss, self.commit_tree(links(("src/up.ts", "../src/main.ts"))))))
        (fx.src / "outside.ts").write_text("loaded from outside the checkout\n")
        for pairs in ((("src/outside.ts", "../../outside.ts"),), (("src/absolute.ts", "/opt/hook/module.ts"),),
                      (("src/dir.ts", "."),), (("src/through.ts", "../src/x/../main.ts"),),
                      (("src/alias.ts", "main.ts"), ("src/chain.ts", "alias.ts"))):
            name = pairs[-1][0]
            with self.subTest(link=pairs[-1]):
                checkout = fx.checkout("stargate", fx.stargate_oss, self.commit_tree(links(*pairs)))
                self.assertIs(head(checkout).local_changes, False, "an ordinary read compares only the bytes")
                self.assertEqual(str(fx.launch(GATEWAY_UNIT_NAME, checkout)), "The gateway checkout cannot be "
                                 f"certified: local changes uncertified: {name} links to something other than a verified "
                                 "regular file the commit tracks.")

        # Certification finishes before it decides: a changed file early in the commit does not end the pass, so a
        # refused link after it still leaves the launch unrecorded.
        def dirty_then_link(work):
            (work / "a.ts").write_text("tracked\n")
            git("add", "a.ts", cwd=work)
            links(("src/zz.ts", "../../outside.ts"))(work)

        checkout = fx.checkout("stargate", fx.stargate_oss, self.commit_tree(dirty_then_link))
        (checkout / "a.ts").write_text("edited before launch\n")
        self.assertIs(head(checkout).local_changes, True, "an ordinary read stops at the first change")
        self.assertEqual(str(fx.launch(GATEWAY_UNIT_NAME, checkout)), "The gateway checkout cannot be certified: "
                         "local changes uncertified: src/zz.ts links to something other than a verified regular file "
                         "the commit tracks.")
        (checkout / "src/zz.ts").unlink()
        (checkout / "src/zz.ts").symlink_to("main.ts")  # Now a change too, and every path is covered.
        self.assertIsNone(fx.launch(GATEWAY_UNIT_NAME, checkout))
        self.assertIs(fleet_sections.decode_launch(fleet_sections.launch_record(GATEWAY_UNIT_NAME).read_text())
                      .clean, False, "a dirty record, once the whole pass succeeded")

        def gitlink(work):
            git("update-index", "--add", "--cacheinfo", f"160000,{fx.st1},vendor/stargate", cwd=work)

        commit = self.commit_tree(gitlink)
        checkout = fx.checkout("stargate", fx.stargate_oss, commit)
        self.assertIs(head(checkout).local_changes, False, "an ordinary read skips another repository's commit")
        self.assertEqual(str(fx.launch(GATEWAY_UNIT_NAME, checkout)), "The gateway checkout cannot be certified: "
                         "local changes uncertified: vendor/stargate is a submodule, whose files are not measured.")

    def test_launch_checks_trust_before_classifying_a_mode_or_type_change(self):
        fx = self.fx

        def link(work):
            (work / "alias.ts").symlink_to(MAIN)
            git("add", "alias.ts", cwd=work)

        checkout = fx.checkout("stargate", fx.stargate_oss, self.commit_tree(link))
        launch = fleet_sections.launch_record(GATEWAY_UNIT_NAME)
        target = checkout / MAIN
        target.chmod(0o775)  # Git sees a changed executable bit, but that cannot hide untrusted write access.
        self.assertIs(head(checkout).local_changes, True)
        self.assertRegex(str(fx.launch(GATEWAY_UNIT_NAME, checkout)), "cannot be certified.*writable by its group")
        self.assertFalse(launch.exists())
        target.chmod(0o755)  # The changed mode on a fully measured file warrants a dirty record, not refusal.
        self.assertIsNone(fx.launch(GATEWAY_UNIT_NAME, checkout))
        self.assertFalse(fleet_sections.decode_launch(launch.read_text()).clean)
        launch.unlink()
        alias = checkout / "alias.ts"
        alias.unlink()
        alias.write_text("a regular file instead\n")
        alias.chmod(0o664)
        self.assertRegex(str(fx.launch(GATEWAY_UNIT_NAME, checkout)), "cannot be certified.*alias.ts is writable")
        self.assertFalse(launch.exists())

    def test_a_link_to_an_unmeasured_tracked_regular_file_refuses_certification(self):
        fx = self.fx

        def link(work):
            (work / "alias.ts").symlink_to(MAIN)
            git("add", "alias.ts", cwd=work)

        checkout = fx.checkout("stargate", fx.stargate_oss, self.commit_tree(link))
        target = checkout / MAIN
        target.unlink()
        for replacement in (None, "fifo", "directory"):
            with self.subTest(replacement=replacement):
                if replacement == "fifo":
                    os.mkfifo(target)
                if replacement == "directory":
                    target.mkdir()
                self.assertIs(head(checkout).local_changes, True)
                self.assertRegex(str(fx.launch(GATEWAY_UNIT_NAME, checkout)),
                                 "alias.ts links to something other than a verified regular file")
                self.assertFalse(fleet_sections.launch_record(GATEWAY_UNIT_NAME).exists())
                if replacement == "fifo":
                    target.unlink()

    def test_a_bare_repository_at_the_checkout_path_certifies_no_launch(self):
        fx = self.fx
        path = fleet_sections.source_checkout(fx.app, "stargate", fx.st2)
        git("clone", "--quiet", "--bare", str(fx.stargate_oss), str(path))
        (path / "HEAD").write_text(f"{fx.st2}\n")
        (path / MAIN).parent.mkdir(parents=True)
        (path / MAIN).write_text("not what the commit holds\n")  # A file on disk no comparison would read.
        self.assertEqual(head(path, trusted=fx.owners).commit, fx.st2)
        self.assertEqual(str(fx.launch(GATEWAY_UNIT_NAME, path)),
                         "The gateway checkout is a bare repository, with no work tree to measure.")
        self.assertFalse(fleet_sections.launch_record(GATEWAY_UNIT_NAME).exists())

    def test_loose_objects_others_can_change_are_never_read(self):
        fx = self.fx
        directory = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        loose = next(path for path in (directory / ".git/objects").iterdir() if len(path.name) == 2)
        target = next(loose.iterdir())
        target.chmod(0o664)
        found = head(directory)
        self.assertIsNone(found.commit)
        self.assertIn(f"{target} is writable by its group or by others", found.why)
        target.chmod(0o444)
        self.assertEqual(head(directory).commit, fx.st2)
        target.rename(loose / "moved")
        os.mkfifo(target)
        self.assertIn(f"{target} is not a regular file", head(directory).why)

    def test_line_ending_rules_never_hide_an_edit(self):
        """A per-directory .gitattributes that normalises line endings would hide a CRLF edit from Git's own
        comparison; the raw bytes are compared instead."""
        fx = self.fx
        work = fx.root / "eol"
        git("init", "--quiet", str(work))
        (work / ".gitattributes").write_text("* text eol=lf\n")
        (work / "main.ts").write_text("one\ntwo\n")
        (work / "run.sh").write_text("#!/bin/sh\n")
        (work / "run.sh").chmod(0o755)
        os.symlink("main.ts", work / "link")
        git("add", ".", cwd=work)
        git("commit", "--quiet", "-m", "eol", cwd=work)
        commit = git("rev-parse", "HEAD", cwd=work)
        self.assertEqual(head(work), git_reader.Head(commit, False, None))
        (work / "main.ts").write_bytes(b"one\r\ntwo\r\n")
        self.assertEqual(git("hash-object", "main.ts", cwd=work), git("rev-parse", "HEAD:main.ts", cwd=work),
                         "Git's own conversion hides the edit")
        self.assertEqual(head(work), git_reader.Head(commit, True, None))
        (work / "main.ts").write_text("one\ntwo\n")
        for change in (lambda: (work / "run.sh").chmod(0o644), lambda: (work / "link").unlink() or
                       (work / "link").write_text("main.ts")):
            with self.subTest(change=change):
                change()
                self.assertEqual(head(work).local_changes, True)

    def test_a_fifo_in_place_of_a_tracked_file_is_a_change_and_is_never_read(self):
        fx = self.fx
        directory = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        (directory / MAIN).unlink()
        os.mkfifo(directory / MAIN)
        self.assertEqual(head(directory), git_reader.Head(fx.st2, True, None))

    def test_a_size_race_is_unknown_in_both_comparison_modes(self):
        fx = self.fx
        directory = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        path = directory / MAIN
        content = path.read_bytes()
        real_fstat = os.fstat
        for owners in (None, fx.owners):
            with self.subTest(certify=owners is not None):
                path.write_bytes(content)
                before = path.stat()
                reads = 0

                def shrink_after_open(fd):
                    nonlocal reads
                    info = real_fstat(fd)
                    if os.path.samestat(info, before):
                        reads += 1
                        if reads == 2:  # After taking the initial size of the descriptor used for hashing.
                            path.write_bytes(b"")
                    return info

                with patch.object(git_reader.os, "fstat", side_effect=shrink_after_open):
                    seen = git_reader.read_repository(directory, fx.owners, Runner(), certify=owners is not None).head
                self.assertEqual(seen, git_reader.Head(fx.st2, None, f"local changes unknown: {path} changed while being measured"))

    def test_only_certification_reads_a_regular_file_with_a_known_wrong_size(self):
        fx = self.fx
        work = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        seen = git_reader.read_repository(work, fx.owners, Runner(), certify=False)
        entry = seen.files[MAIN]
        (work / MAIN).write_bytes(b"x" * (entry.size + 1))
        with patch("builtins.open", wraps=open) as opened:
            self.assertEqual(git_reader.local_changes([entry], work, fx.st2, fx.owners, False),
                             git_reader.Head(fx.st2, True, None))
            opened.assert_not_called()
            self.assertEqual(git_reader.local_changes([entry], work, fx.st2, fx.owners, True),
                             git_reader.Head(fx.st2, True, None))
            opened.assert_called_once()

    def test_a_tree_path_that_leaves_the_work_tree_is_never_opened(self):
        fx = self.fx
        work = fx.checkout("stargate", fx.stargate_oss, fx.st2)
        (fx.src / "outside.txt").write_text("outside the checkout\n")
        blob = git("hash-object", "-w", "--stdin", cwd=work)  # empty input: any blob will do
        inner = git("mktree", cwd=work, input=f"100644 blob {blob}\toutside.txt\n")
        tree = git("mktree", cwd=work, input=f"040000 tree {inner}\t..\n")
        commit = git("commit-tree", "-m", "escape", tree, cwd=work)
        git("update-ref", "HEAD", commit, cwd=work)
        with patch.object(git_reader, "worktree_blob", wraps=git_reader.worktree_blob) as measured:
            self.assertEqual(head(work), git_reader.Head(
                commit, None, "local changes unknown: the commit names a path that leaves the work tree"))
        measured.assert_not_called()

    def test_a_tracked_name_with_a_carriage_return_is_compared_losslessly(self):
        fx = self.fx
        work = fx.root / "carriage"
        git("init", "--quiet", str(work))
        (work / "odd\rname.txt").write_bytes(b"tracked\n")
        (work / "caf\xe9.txt".encode("latin-1").decode("utf-8", "surrogateescape")).write_text("bytes\n")
        git("add", ".", cwd=work)
        git("commit", "--quiet", "-m", "odd names", cwd=work)
        self.assertEqual(head(work), git_reader.Head(git("rev-parse", "HEAD", cwd=work), False, None))

    def test_a_blob_git_cannot_size_makes_pins_unavailable_not_a_crash(self):
        fx = self.fx
        repo = fx.deployment({"stargate": {"repository": "oss/stargate", "commit": fx.st2}})
        blob = git("rev-parse", "HEAD:pins.json", cwd=repo)
        (repo / ".git/objects" / blob[:2] / blob[2:]).unlink()
        runner = Runner()
        result = inventory(fx.config(deployment=repo, fleet=fx.fleet({"stargate": {"ref": fx.st2}})), runner,
                           fetch_upstream=False)
        self.assertIn(f"deployment repository {repo}: pins.json at {result['deploymentRepository']['head'][:12]} "
                      "cannot be read: Git could not read its size", result["evidence"])
        self.assertIn("unknown: deployment repository pins.json is unknown", result["components"]["stargate"]["evidence"])
        # IRC too: fleet.json says it is not deployed, but the unreadable pins.json outranks it.
        self.assertEqual(set(result["components"]), {"subspace", "stargate", "irc"})
        self.assertEqual(sum("--full-tree" in call for call in runner.calls), 1, "one listing serves every component")

    def test_a_tree_named_by_head_cannot_publish_pins_from_a_bare_repository(self):
        repo = self.fx.deployment({"stargate": {"repository": "oss/stargate", "commit": self.fx.st1}})
        tree = git("rev-parse", "HEAD^{tree}", cwd=repo)
        bare = self.fx.root / "deployment.git"
        git("clone", "--quiet", "--bare", str(repo), str(bare))
        for directory, dotgit in ((bare, bare), (repo, repo / ".git")):
            for object_id in (tree, "0" * 40):
                with self.subTest(directory=directory, object_id=object_id):
                    (dotgit / "HEAD").write_text(object_id + "\n")
                    runner = Runner()
                    result = inventory(self.fx.config(deployment=directory), runner, fetch_upstream=False)
                    self.assertIsNone(result["deploymentRepository"]["head"])
                    self.assertIsNone(result["components"]["stargate"]["desiredPin"])
                    self.assertTrue(any("HEAD does not name a readable commit object" in line
                                        for line in result["evidence"]))
                    self.assertFalse(any("ls-tree" in call for call in runner.calls))

if __name__ == "__main__":
    unittest.main()
