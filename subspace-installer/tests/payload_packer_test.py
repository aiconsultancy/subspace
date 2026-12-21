"""Direct checks of the snapshot and release payload packers."""

import io
import json
import os
import shlex
import shutil
import stat
import subprocess
import tarfile
import unittest

from payload_fixtures import (BSDTAR, EXECUTABLES, INVALID_LISTS, LIST_ENTRIES, LISTS, NON_ASCII_ORIGIN, ORIGIN,
                              ORIGINS, PACKER, PATHS, PS_PACKER, RECEIVER, RECEIVER_TOOLS, REPO, SANITISED,
                              SHELL_LIST_ERRORS, VALID_LIST, PayloadFixture, listed_paths, receiver_tools,
                              run_by_path)


class PackerTests(PayloadFixture):
    def setUp(self):
        super().setUp()
        self.output = self.work / "direct-output"
        self.output.mkdir(mode=0o700)
        self.capture, self.sent_record, self.receiver = (self.output / name for name in
                                                       ("payload.tgz", "source.json", "receiver.sh"))

    def archive(self, *, powershell=False, locale=None, fails=False, publish=False):
        for path in (self.capture, self.sent_record, self.receiver):
            path.unlink(missing_ok=True)
        root = self.root / "subspace-installer"
        if powershell:
            script = self.work / "direct-packer.ps1"
            script.write_text("param($Packer, $Tree, $Out)\n$ErrorActionPreference = 'Stop'\n. $Packer\nNew-Payload $Tree $Out\n")
            command = ["pwsh", "-NoProfile", "-File", script, root / "pack-payload.ps1", self.root, self.output]
        else:
            # OUT is relative to the caller, not to the payload tree the packer changes into.
            command = ["sh", root / "pack-payload.sh", self.output.name, self.root]
        env = {**os.environ, "PATH": str(self.tools) + os.pathsep + os.environ["PATH"]}
        if locale:
            env["LC_ALL"] = locale
        result = subprocess.run(command, cwd=self.work, env=env, capture_output=True, text=True, timeout=30)
        if fails:
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
            return result.stdout + result.stderr
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        packed = self.capture.read_bytes()
        if publish:
            argv = self.receiver_argv(self.sent_record.read_bytes(), packed, mode="install")
            subprocess.run(argv, env={**os.environ, "PATH": self.vm_path}, capture_output=True, check=True, timeout=10)
            self.assert_no_staging()
        return packed

    @receiver_tools
    def test_a_private_file_in_a_posix_release_is_never_sent(self):
        private = self.tracked.with_suffix(".sh")
        private.write_text("# fixture\n")
        private.chmod(0o600)
        self.assertIn("not world-readable", self.archive(fails=True))
        self.assertFalse(self.capture.exists())

    def test_out_is_resolved_by_entering_it_before_the_checkout(self):
        # Relative to the caller, through ./ and .., absolute, and a folder named like a drive: each is resolved by
        # entering it (cd && pwd) before the packer changes into the checkout, as a drive-qualified C:/ path under
        # Git for Windows' sh needs. Native Git for Windows is not run here.
        drive = self.work / "C:" / "payload"
        drive.mkdir(parents=True)
        root = self.root / "subspace-installer"
        env = {**os.environ, "PATH": str(self.tools) + os.pathsep + os.environ["PATH"]}
        for out, folder in (("direct-output", self.output), ("./direct-output", self.output),
                            ("C:/payload/../../direct-output", self.output), (str(self.output), self.output),
                            ("C:/payload", drive)):
            with self.subTest(out=out):
                for name in ("payload.tgz", "source.json", "receiver.sh"):
                    (folder / name).unlink(missing_ok=True)
                result = subprocess.run(["sh", root / "pack-payload.sh", out, self.root], cwd=self.work, env=env,
                                        capture_output=True, text=True, timeout=30)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(sorted(path.name for path in folder.iterdir()),
                                 ["payload.tgz", "receiver.sh", "source.json"])
        missing = subprocess.run(["sh", root / "pack-payload.sh", "no-such-folder", self.root], cwd=self.work, env=env,
                                 capture_output=True, text=True, timeout=30)
        self.assertNotEqual(missing.returncode, 0)
        self.assertIn("Could not enter the payload output directory no-such-folder.", missing.stderr)

    def test_clean_checkout_and_redacted_origin(self):
        commit = self.init()
        self.git("remote", "add", "origin", ORIGIN)
        self.assertEqual(self.metadata(self.archive()), {"repo": SANITISED, "commit": commit, "localChanges": False})

    def test_a_missing_branch_ref_is_refused(self):
        self.git("init", "--quiet")
        self.assertIn("Git cannot read this checkout's HEAD", self.archive(fails=True))
        self.assertFalse(self.capture.exists())

    def test_a_broken_branch_ref_is_refused(self):
        self.init()
        branch = self.git("symbolic-ref", "HEAD")
        (self.root / ".git" / branch).write_text("not a commit\n")
        self.assertIn("Git cannot read this checkout's HEAD", self.archive(fails=True))
        self.assertFalse(self.capture.exists())

    def assert_origins(self, commit, metadata):
        for origin, expected in ORIGINS:
            with self.subTest(origin=origin):
                self.git("config", "remote.origin.url", origin)
                self.assertEqual(metadata(), {"repo": expected, "commit": commit, "localChanges": False})

    def test_only_https_origins_are_recorded(self):
        self.assert_origins(self.init(), lambda: self.metadata(self.archive()))

    def test_bash_origin_filter_is_independent_of_utf8_collation(self):
        locales = subprocess.run(["locale", "-a"], check=True, capture_output=True, text=True).stdout.splitlines()
        locale = next((name for name in locales if name.lower().replace("-", "") == "en_us.utf8"), None)
        if locale is None:
            self.skipTest("needs the en_US.UTF-8 locale")
        commit = self.init()
        for origin, expected in ((ORIGIN, SANITISED), (NON_ASCII_ORIGIN, None), *ORIGINS[-2:]):
            with self.subTest(origin=origin):
                self.git("config", "remote.origin.url", origin)
                self.assertEqual(self.metadata(self.archive(locale=locale)),
                                 {"repo": expected, "commit": commit, "localChanges": False})

    def assert_payload_changes(self, commit, archive, repo=None):
        expected = {"repo": repo, "commit": commit, "localChanges": False}
        self.outside.write_text("changed outside the payload\n")
        self.assertEqual(self.metadata(archive()), expected)
        untracked = self.tracked.parent / "untracked fixture.txt"
        untracked.write_text("additional payload\n")
        packaged = archive()
        with tarfile.open(fileobj=io.BytesIO(packaged), mode="r:gz") as payload:
            self.assertIn(f"{PATHS[0]}/{untracked.name}", payload.getnames())
            self.assertNotIn(self.outside.name, payload.getnames())
        self.assertEqual(self.metadata(packaged), {**expected, "localChanges": True})

    def assert_hidden_changes(self, commit, archive):
        """Git status skips assume-unchanged and skip-worktree entries, but tar ships the files on disk."""
        for flag in ("assume-unchanged", "skip-worktree"):
            with self.subTest(flag=flag):
                self.git("update-index", f"--{flag}", str(self.tracked))
                self.tracked.write_text("hidden change\n")
                self.assertEqual(self.git("status", "--porcelain", "--", str(self.tracked)), "")
                self.assertEqual(self.metadata(archive()), {"repo": None, "commit": commit, "localChanges": True})
                self.tracked.write_text("payload\n")
                self.git("update-index", f"--no-{flag}", str(self.tracked))

    def test_local_changes_hash_the_packed_files(self):
        self.assert_hidden_changes(self.init(), self.archive)

    def assert_archive_is_the_snapshot(self, archive):
        """Changes after Git has archived the snapshot reach neither the archive nor the receiver sent. Only the
        bash run sees this shim: a Git alias, as install.ps1 uses, puts Git's own directory first on PATH."""
        shim = self.tools / "git"
        git = shlex.quote(shutil.which("git"))
        tracked = shlex.quote(str(self.tracked))
        receiver = self.root / "subspace-installer/vm/receive-payload.sh"
        shim.write_text(f'''#!/bin/sh
for arg do
    if [ "$arg" = archive ]; then
        {git} "$@" || exit $?
        printf 'changed after archiving\\n' > {tracked}
        printf 'exit 71\\n' > {shlex.quote(str(receiver))}
        exit 0
    fi
done
exec {git} "$@"
''')
        shim.chmod(0o755)
        packaged = archive()
        self.assertIs(self.metadata(packaged)["localChanges"], False)
        self.assertEqual(self.tracked.read_text(), "changed after archiving\n")
        self.assertEqual(receiver.read_text(), "exit 71\n")
        self.assertEqual(self.receiver.read_text(), RECEIVER)
        with tarfile.open(fileobj=io.BytesIO(packaged), mode="r:gz") as payload:
            self.assertEqual(payload.extractfile(f"{PATHS[0]}/{self.tracked.name}").read(), b"payload\n")
            self.assertEqual(payload.extractfile(str(receiver.relative_to(self.root))).read(), RECEIVER.encode())
        self.tracked.write_text("payload\n")
        receiver.write_text(RECEIVER)
        shim.unlink()

    def assert_snapshot_cases(self, archive, shim_git=True):
        link = self.tracked.parent / "tracked-link"
        link.symlink_to(self.tracked.name)
        spaced = self.tracked.parent / "tracked space.txt"
        spaced.write_text("spaces\n")
        forced = self.tracked.parent / "force-added.fixture"
        forced.write_text("force-added\n")
        excluded = self.tracked.parent / "excluded.fixture"
        excluded.write_text("do not ship\n")
        excludes = self.work / "repo excludes"
        excludes.write_text("*.fixture\n")
        self.git("config", "core.excludesFile", str(excludes))
        # The file is hashed as `git add` would (eol=lf), and archived with no export-ignore or output conversion.
        (self.tracked.parent / ".gitattributes").write_text("fixture.txt text eol=lf export-ignore\n")
        self.git("add", ".")
        self.git("commit", "-qm", "Snapshot fixtures")
        if shim_git:
            self.assert_archive_is_the_snapshot(archive)
        # Each change from the committed state, undone afterwards. CRLF on disk is no change under eol=lf, as for
        # `git status`.
        changes = {
            "clean": (False, lambda: None, lambda: None),
            "forced": (True, lambda: self.git("add", "-f", str(forced)),
                       lambda: self.git("rm", "-q", "--cached", str(forced))),
            "CRLF": (False, lambda: self.tracked.write_bytes(b"payload\r\n"),
                     lambda: self.tracked.write_bytes(b"payload\n")),
            "mode": (True, lambda: self.tracked.chmod(0o755), lambda: self.tracked.chmod(0o644)),
            "delete": (True, lambda: self.git("rm", "-q", "--", str(spaced)),
                       lambda: self.git("checkout", "-q", "HEAD", "--", str(spaced))),
        }
        for change, (expected, apply, undo) in changes.items():
            with self.subTest(change=change):
                apply()
                index = (self.root / ".git/index").read_bytes()
                objects = set((self.root / ".git/objects").rglob("*"))
                try:
                    data = archive()
                    self.assertIs(self.metadata(data)["localChanges"], expected)
                    self.assertEqual((self.root / ".git/index").read_bytes(), index)
                    self.assertEqual(set((self.root / ".git/objects").rglob("*")), objects)
                finally:
                    undo()
                with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as payload:
                    self.assertEqual(payload.getmember(f"{PATHS[0]}/{link.name}").linkname, self.tracked.name)
                    self.assertNotIn(f"{PATHS[0]}/{excluded.name}", payload.getnames())
                    self.assertEqual(f"{PATHS[0]}/{forced.name}" in payload.getnames(), change == "forced")
                    self.assertEqual(f"{PATHS[0]}/{spaced.name}" in payload.getnames(), change != "delete")
                    item = payload.getmember(f"{PATHS[0]}/{self.tracked.name}")
                    self.assertEqual(bool(item.mode & 0o111), change == "mode")
                    self.assertEqual(payload.extractfile(item).read(), b"payload\n", "the committed line endings")
        self.tracked.chmod(0o640)
        self.assertRegex(archive(fails=True), rf"not world-readable[^\n]*: {PATHS[0]}/{self.tracked.name}")
        self.assertFalse(self.capture.exists())

    def test_bash_snapshot_archives_and_compares_the_same_tree(self):
        self.init()
        self.assert_snapshot_cases(self.archive)

    def test_local_changes_only_considers_shipped_paths(self):
        self.assert_payload_changes(self.init(), self.archive)

    def test_tracked_changes_with_no_origin(self):
        commit = self.init()
        self.tracked.write_text("changed\n")
        for staged in (False, True):
            with self.subTest(staged=staged):
                if staged:
                    self.git("add", str(self.tracked))
                self.assertEqual(self.metadata(self.archive()),
                                 {"repo": None, "commit": commit, "localChanges": True})

    def test_non_git_payload_does_not_inherit_the_enclosing_repositories_origin(self):
        expected = {"repo": None, "commit": None, "localChanges": None}
        self.assertEqual(self.metadata(self.archive()), expected)
        release_record = self.sent_record.read_bytes()
        if shutil.which("pwsh") and BSDTAR:
            self.powershell_host()
            self.assertEqual(self.metadata(self.archive(powershell=True)), expected)
            self.assertEqual(self.sent_record.read_bytes(), release_record)
        self.git("init", "--quiet", root=self.work)
        self.git("add", self.root.name, root=self.work)
        self.git("commit", "--quiet", "-m", "Unrelated repository", root=self.work)
        self.git("remote", "add", "origin", ORIGIN, root=self.work)
        (self.tracked.parent / ".env").write_text("FIXTURE=not-shipped\n")
        with tarfile.open(fileobj=io.BytesIO(self.archive()), mode="r:gz") as payload:
            self.assertNotIn(f"{PATHS[0]}/.env", payload.getnames())
        self.assertEqual(self.metadata(self.archive()), expected)

    @unittest.skipUnless(BSDTAR, "needs libarchive tar (bsdtar)")
    def test_bsdtar_sends_metadata_and_payload_files(self):
        (self.tools / "tar").symlink_to(BSDTAR)
        self.assertEqual(self.metadata(self.archive()), {"repo": None, "commit": None, "localChanges": None})
        self.assert_payload_changes(self.init(), self.archive)

    @unittest.skipUnless(shutil.which("pwsh"), "needs PowerShell (pwsh)")
    @unittest.skipUnless(BSDTAR and os.name == "posix", "needs bsdtar and the POSIX SSH fixture")
    def test_powershell_packages_the_same_metadata(self):
        self.powershell_host()

        def packaged(**options):
            return self.archive(powershell=True, **options)

        def metadata():
            return self.metadata(packaged())

        self.assertEqual(metadata(), {"repo": None, "commit": None, "localChanges": None})
        commit = self.init()
        self.git("remote", "add", "origin", ORIGIN)
        self.assert_payload_changes(commit, packaged, repo=SANITISED)
        (self.tracked.parent / "untracked fixture.txt").unlink()
        self.assertEqual(metadata(), {"repo": SANITISED, "commit": commit, "localChanges": False})
        self.assert_origins(commit, metadata)
        self.tracked.write_text("changed\n")
        self.git("remote", "set-url", "origin", ORIGIN)
        self.assertEqual(metadata(), {"repo": SANITISED, "commit": commit, "localChanges": True})
        self.assertEqual(self.receiver.read_bytes(), RECEIVER.encode(), "both installers send the receiver bytes unchanged")
        self.tracked.write_text("payload\n")
        self.git("remote", "remove", "origin")
        self.assert_hidden_changes(commit, packaged)
        self.assert_snapshot_cases(packaged, shim_git=False)
        self.tracked.chmod(0o644)
        self.assert_windows_checkout_modes(packaged)
        # A broken .git inside a valid enclosing checkout: PowerShell packs its own tree, or nothing.
        (self.root / ".git").rename(self.work / "saved.git")
        (self.root / ".git").write_text(f"gitdir: {self.work / 'missing'}\n")
        self.git("init", "--quiet", root=self.work)
        self.git("add", "--", self.root.name, root=self.work)
        self.git("commit", "--quiet", "-m", "Enclosing checkout", root=self.work)
        self.assertIn("not a git repository", packaged(fails=True))
        self.assertFalse(self.capture.exists())
        (self.root / ".git").unlink()
        (self.work / "saved.git").rename(self.root / ".git")
        # A release on Windows: tar.exe loses executable bits, and the files the VM runs keep theirs. The archive is
        # checked on the host; it is published only where the Linux receiver's tools are.
        shutil.rmtree(self.root / ".git")
        listing = self.setup.parents[1] / "lib/payload.list"
        listing.write_bytes(listing.read_bytes().replace(b"\n", b"\r\n"))
        self.setup.chmod(0o644)
        with tarfile.open(fileobj=io.BytesIO(packaged()), mode="r:gz") as payload:
            entries = [member for member in payload.getmembers() if member.name == "subspace-installer/vm/setup.sh"]
            self.assertTrue(entries[-1].mode & 0o111, "the last entry, which the VM keeps, is executable")
        self.assertEqual(json.loads(self.sent_record.read_text()), {"repo": None, "commit": None, "localChanges": None})
        if RECEIVER_TOOLS:
            packaged(publish=True)
            self.assertTrue((self.installed / "subspace-installer/vm/setup.sh").stat().st_mode & 0o111)
            self.assertFalse((self.installed / PATHS[0] / self.tracked.name).stat().st_mode & 0o111)
        self.assert_invalid_root_refused(packaged)
        vm = self.setup.parent
        external = vm.rename(self.work / "outside-vm")
        vm.symlink_to(external, target_is_directory=True)
        self.assertIn("contains a symbolic link or reparse point", packaged(fails=True))
        self.assertFalse(self.capture.exists(), "Windows did not include files via a linked directory")
        vm.unlink()
        external.rename(vm)
        target = self.work / "outside.sh"
        target.write_text("never put these bytes in the release\n")
        self.setup.unlink()
        self.setup.symlink_to(target)
        self.assertIn("contains a symbolic link or reparse point", packaged(fails=True))
        self.assertFalse(self.capture.exists(), "Windows did not include the linked file's target")

    def test_release_and_snapshot_require_a_regular_receiver(self):
        receiver = self.setup.with_name("receive-payload.sh")
        self.init()
        receiver.unlink()
        receiver.symlink_to("setup.sh")
        self.assertIn("snapshot payload receiver is not a regular file", self.archive(fails=True))
        shutil.rmtree(self.root / ".git")
        self.assertIn("release payload receiver is not a regular file", self.archive(fails=True))
        self.assertFalse(self.capture.exists())

    def assert_list_grammar(self, command, decode, errors):
        path = self.root / "subspace-installer/host-payload/excludes"
        path.write_bytes(VALID_LIST)
        self.assertEqual(listed_paths(path), LIST_ENTRIES)
        result = subprocess.run(command, capture_output=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(decode(result.stdout), LIST_ENTRIES)
        for data, kind in INVALID_LISTS.items():
            with self.subTest(data=data):
                path.write_bytes(data)
                with self.assertRaises(ValueError):
                    listed_paths(path)
                result = subprocess.run(command, capture_output=True, timeout=30)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(errors[kind], result.stderr)

    def test_shell_lists_match_python_grammar(self):
        lists = self.root / "subspace-installer/host-payload"
        self.assert_list_grammar(["sh", lists / "lines.sh", lists / "excludes"],
                                 lambda output: output.decode("utf-8").split("\n")[:-1], SHELL_LIST_ERRORS)
        excluded = "subspace-irc/excluded fixture.txt"
        (self.root / excluded).touch()
        (lists / "excludes").write_bytes(VALID_LIST + b"\n" + excluded.encode())
        with tarfile.open(fileobj=io.BytesIO(self.archive()), mode="r:gz") as payload:
            self.assertNotIn(excluded, payload.getnames())
        for data, kind in INVALID_LISTS.items():
            with self.subTest(packer_input=data):
                (lists / "excludes").write_bytes(data)
                error = self.archive(fails=True)
                self.assertIn("payload excludes list", error)
                self.assertIn(SHELL_LIST_ERRORS[kind].decode(), error)
                self.assertEqual(list(self.output.iterdir()), [])

    @unittest.skipUnless(shutil.which("pwsh"), "needs PowerShell (pwsh)")
    def test_powershell_lists_match_python_grammar(self):
        fixture = self.work / "read-list.ps1"
        fixture.write_text("param($Packager, $Tree)\n$ErrorActionPreference = 'Stop'\n. $Packager\n"
                           "ConvertTo-Json -Compress -InputObject @(Read-PayloadList $Tree 'excludes')\n")
        self.assert_list_grammar(["pwsh", "-NoProfile", "-File", fixture, PS_PACKER, self.root], json.loads,
                                 {"control": b"Control character in payload list: excludes",
                                  "bom": b"Byte-order mark in payload list: excludes",
                                  "encoding": b"Invalid UTF-8 in payload list: excludes"})

    def assert_windows_checkout_modes(self, archive):
        """Without executable bits on disk (core.fileMode false), a tracked file keeps its index mode and a new one,
        as `git add` stages it, is not executable."""
        self.git("config", "core.fileMode", "false")
        self.setup.chmod(0o644)
        other = self.setup.with_name("helper.sh")
        other.write_text("#!/bin/sh\n")
        try:
            with tarfile.open(fileobj=io.BytesIO(archive()), mode="r:gz") as payload:
                modes = {name: bool(payload.getmember(f"subspace-installer/vm/{name}").mode & 0o111)
                         for name in ("setup.sh", "helper.sh")}
            self.assertEqual(modes, {"setup.sh": True, "helper.sh": False})
        finally:
            other.unlink()
            self.setup.chmod(0o755)
            self.git("config", "core.fileMode", "true")

    def test_without_executable_bits_a_tracked_file_keeps_its_index_mode(self):
        self.init()
        self.assert_windows_checkout_modes(self.archive)

    def test_a_tracked_file_replaced_by_a_directory_is_a_deletion_plus_additions(self):
        commit = self.init()
        self.tracked.unlink()
        self.tracked.mkdir()
        (self.tracked / "inside.txt").write_text("in the new directory\n")
        data = self.archive()
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as payload:
            self.assertTrue(payload.getmember(f"{PATHS[0]}/fixture.txt").isdir())
            self.assertEqual(payload.extractfile(f"{PATHS[0]}/fixture.txt/inside.txt").read(), b"in the new directory\n")
        self.assertEqual(json.loads(self.sent_record.read_bytes()), {"repo": None, "commit": commit,
                                                                     "localChanges": True})

    def test_the_executable_lists_name_files_git_keeps_executable(self):
        # What the VM runs by path and the other executables: one list each, with no file in both.
        others = listed_paths(EXECUTABLES)
        self.assertFalse(run_by_path() & set(others))
        listed = sorted(run_by_path()) + others
        roots = [line for line in (LISTS / "roots").read_text().splitlines() if line and not line.startswith("#")]
        modes = subprocess.run(["git", "-C", REPO, "ls-files", "-s", "--", *roots], capture_output=True, text=True,
                               check=True).stdout.splitlines()
        self.assertEqual(sorted(line.split("\t")[1] for line in modes if line.startswith("100755 ")), sorted(listed))
        self.assertIn("subspace-installer/vm/setup.sh", listed)

    def test_a_pristine_crlf_checkout_records_no_local_changes_and_ships_lf(self):
        """Git for Windows checks text out with CRLF (core.autocrlf true): hashed as `git status` would, it is the
        committed tree, and the VM gets the committed LF bytes."""
        commit = self.init()
        self.git("config", "core.autocrlf", "true")
        self.tracked.write_bytes(b"payload\r\n")
        data = self.archive()
        self.assertEqual(self.metadata(data), {"repo": None, "commit": commit, "localChanges": False})
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as payload:
            self.assertEqual(payload.extractfile(f"{PATHS[0]}/{self.tracked.name}").read(), b"payload\n")

    def test_without_executable_bits_on_posix_a_private_file_is_still_refused(self):
        self.init()
        self.git("config", "core.fileMode", "false")
        self.tracked.chmod(0o600)
        self.assertRegex(self.archive(fails=True), rf"not world-readable[^\n]*: {PATHS[0]}/{self.tracked.name}")

    def test_a_readable_file_under_a_private_directory_is_never_sent(self):
        # The directory above a listed root, which a release archive does not hold, is checked too.
        (self.root / "scripts").chmod(0o700)
        self.assertRegex(self.archive(fails=True), r"not world-readable[^\n]*: scripts")
        (self.root / "scripts").chmod(0o755)
        directory = self.tracked.parent / "private-dir"
        directory.mkdir(mode=0o700)
        (directory / "mode-644").write_text("Fixture.\n")
        for git in (False, True):
            with self.subTest(git=git):
                if git:
                    self.init()
                self.assertIn("not world-readable", self.archive(fails=True))
                self.assertFalse(self.capture.exists())

    def test_release_refuses_a_symbolic_link_above_a_listed_root(self):
        scripts = self.root / "scripts"
        private = scripts.rename(self.work / "private-scripts")
        private.chmod(0o700)
        scripts.symlink_to(private, target_is_directory=True)
        self.assertIn("is not a real directory: scripts", self.archive(fails=True))
        self.assertFalse(self.capture.exists())

    def test_release_refuses_a_failed_git_lookup_or_root_inspection(self):
        find = self.tools / "find"
        real = shlex.quote(shutil.which("find"))
        for condition, expected in (('[ "$1" = . ]', "Could not check whether the installer tree has .git"),
                                    ('[ "$1" != . ]', "Could not inspect the release payload roots")):
            with self.subTest(condition=condition):
                find.write_text(f'#!/bin/sh\nif {condition}; then exit 1; fi\nexec {real} "$@"\n')
                find.chmod(0o755)
                self.assertIn(expected, self.archive(fails=True))
                self.assertFalse(self.capture.exists())

    def test_a_directory_replaced_by_a_symlink_is_a_leaf(self):
        """The counterpart of a file replaced by a directory: the link is sent as a link, the tracked files under it
        are deletions, and nothing is read through it."""
        commit = self.init()
        directory = self.tracked.parent / "lib"
        target = self.work / "outside"
        target.mkdir()
        (target / "fixture.py").write_text("outside the checkout\n")
        shutil.rmtree(directory)
        directory.symlink_to(target)
        with tarfile.open(fileobj=io.BytesIO(self.archive()), mode="r:gz") as payload:
            member = payload.getmember(f"{PATHS[0]}/lib")
            self.assertEqual((member.issym(), member.linkname), (True, str(target)))
            self.assertFalse([name for name in payload.getnames() if name.startswith(f"{PATHS[0]}/lib/")])
        self.assertEqual(json.loads(self.sent_record.read_bytes()), {"repo": None, "commit": commit,
                                                                     "localChanges": True})

    def test_any_name_git_can_stage_is_sent(self):
        self.init()
        names = ("carriage\rreturn.txt", "tab\tname.txt", '"quoted.txt', "new\nline.txt")
        for name in names:
            (self.tracked.parent / name).write_text("odd\n")
        with tarfile.open(fileobj=io.BytesIO(self.archive()), mode="r:gz") as payload:
            for name in names:
                self.assertEqual(payload.extractfile(f"{PATHS[0]}/{name}").read(), b"odd\n")

    def test_a_legacy_crlf_blob_is_unchanged_and_ships_as_committed(self):
        """A file committed with CRLF before any line-ending rule: Git keeps its CRLF under core.autocrlf, so a
        pristine checkout is no change, and the VM gets the committed bytes."""
        self.tracked.write_bytes(b"payload\r\n")
        commit = self.init()
        self.git("config", "core.autocrlf", "true")
        self.assertEqual(self.git("status", "--porcelain"), "")
        data = self.archive()
        self.assertEqual(self.metadata(data), {"repo": None, "commit": commit, "localChanges": False})
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as payload:
            self.assertEqual(payload.extractfile(f"{PATHS[0]}/{self.tracked.name}").read(), b"payload\r\n")

    def test_an_entry_git_cannot_read_sends_nothing(self):
        """Git failing to stage a link (injected) or a file it cannot open stops the install before SSH."""
        self.init()
        link = self.tracked.parent / "link"
        link.symlink_to("target")
        shim = self.tools / "git"
        shim.write_text(f"""#!/bin/sh
for arg do
    if [ "$arg" = add ]; then echo "error: readlink({PATHS[0]}/link): Input/output error" >&2; exit 128; fi
done
exec {shlex.quote(shutil.which("git"))} "$@"
""")
        shim.chmod(0o755)
        self.assertIn("Git could not snapshot the installer payload", self.archive(fails=True))
        self.assertFalse(self.capture.exists(), "nothing reaches the VM")
        shim.unlink()
        if os.geteuid() != 0:
            self.tracked.chmod(0)
            self.addCleanup(self.tracked.chmod, 0o644)
            self.assertIn("Git could not snapshot the installer payload", self.archive(fails=True))
            self.assertFalse(self.capture.exists(), "nothing reaches the VM")

    def test_a_symlink_target_is_kept_byte_for_byte(self):
        self.init()
        link = self.tracked.parent / "newline-link"
        link.symlink_to("target\n")
        with tarfile.open(fileobj=io.BytesIO(self.archive()), mode="r:gz") as payload:
            self.assertEqual(payload.getmember(f"{PATHS[0]}/{link.name}").linkname, "target\n")

    def test_a_checkout_git_cannot_snapshot_is_refused_never_sent_as_a_release(self):
        self.init()
        (self.tracked.parent / ".env").write_text("FIXTURE=ignored, never sent\n")
        tools = self.work / "no-git"
        tools.mkdir()
        for name in ("sh", "tar", "gzip", "sed", "grep", "cat", "tr", "head", "xargs", "find", "uname", "mktemp", "rm",
                     "mv", "awk", "iconv"):
            if shutil.which(name):
                (tools / name).symlink_to(shutil.which(name))
        out = self.work / "packed"
        out.mkdir()

        def pack(path):
            return subprocess.run([shutil.which("sh"), str(PACKER), str(out), str(self.root)], cwd=self.work,
                                  capture_output=True, text=True, env={**os.environ, "PATH": path})

        result = pack(str(tools))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("This is a Git checkout, and Git is not installed. Fix that, install full Git", result.stderr)
        self.assertIn("or install from a clean release archive", result.stderr)
        # A .git Git refuses: Git's own message, then the same instructions.
        (self.root / ".git").rename(self.work / "saved.git")
        (self.root / ".git").write_text(f"gitdir: {self.work / 'missing'}\n")
        # Inside a valid enclosing checkout too: the installer's own tree is packed, or nothing.
        self.git("init", "--quiet", root=self.work)
        self.git("add", "--", self.root.name, root=self.work)
        self.git("commit", "--quiet", "-m", "Enclosing checkout", root=self.work)
        result = pack(os.environ["PATH"])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Git cannot read this checkout: fatal: not a git repository", result.stderr)
        self.assertEqual(sorted(path.name for path in out.iterdir()), [],
                         "no archive or record is written")

    def test_git_before_sha256_gets_no_object_format_option(self):
        commit = self.init()
        shim = self.tools / "git"
        shim.write_text(f"""#!/bin/sh
for arg do
    case $arg in --object-format*) echo "error: unknown option \\`object-format'" >&2; exit 129 ;; esac
done
exec {shlex.quote(shutil.which("git"))} "$@"
""")
        shim.chmod(0o755)
        self.assertEqual(self.metadata(self.archive()), {"repo": None, "commit": commit, "localChanges": False})

    def test_an_empty_roots_list_sends_nothing(self):
        self.init()
        (self.root / "subspace-installer/host-payload/roots").write_text("# nothing\r\n\r\n")
        self.assertIn("The payload roots list names no directory", self.archive(fails=True))
        self.assertFalse(self.capture.exists(), "nothing reaches the VM")

    def assert_invalid_root_refused(self, archive):
        roots = self.root / "subspace-installer/host-payload/roots"
        original = roots.read_bytes()
        roots.write_bytes(original + b"scripts/../subspace-api\n")
        try:
            self.assertIn("Invalid payload", archive(fails=True))
            self.assertFalse(self.capture.exists())
        finally:
            roots.write_bytes(original)

    def test_release_refuses_an_invalid_root(self):
        self.assert_invalid_root_refused(self.archive)

    def test_roots_keeps_an_unterminated_final_line(self):
        roots = self.root / "subspace-installer/host-payload/roots"
        roots.write_text("\n".join(PATHS))
        self.metadata(self.archive())
        commit = self.init()
        self.assertEqual(self.metadata(self.archive())["commit"], commit)

    def test_missing_excludes_send_nothing(self):
        excludes = self.root / "subspace-installer/host-payload/excludes"
        excludes.unlink()
        self.assertIn("Could not read the payload excludes list", self.archive(fails=True))
        self.assertEqual(list(self.output.iterdir()), [])

    def test_partially_read_excludes_send_nothing(self):
        excludes = self.root / "subspace-installer/host-payload/excludes"
        excludes.write_text("fail-this-read\n")
        tr = self.tools / "tr"
        tr.write_text(f'''#!/bin/sh
IFS= read -r line || :
if [ "$line" = fail-this-read ]; then printf 'node_modules\\n'; exit 1; fi
{{ printf '%s\\n' "$line"; cat; }} | {shlex.quote(shutil.which("tr"))} "$@"
''')
        tr.chmod(0o755)
        error = self.archive(fails=True)
        self.assertIn("Could not read the list bytes", error)
        self.assertIn("Could not read the payload excludes list", error)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_failed_utf8_validator_sends_nothing(self):
        excludes = self.root / "subspace-installer/host-payload/excludes"
        excludes.write_text("fail-this-validation\n")
        iconv = self.tools / "iconv"
        iconv.write_text(f'''#!/bin/sh
input=$(cat)
case $input in fail-this-validation) exit 1 ;; esac
printf '%s\\n' "$input" | {shlex.quote(shutil.which("iconv"))} "$@"
''')
        iconv.chmod(0o755)
        error = self.archive(fails=True)
        self.assertIn("Invalid UTF-8 in the list", error)
        self.assertIn("Could not read the payload excludes list", error)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_a_dangling_git_link_or_unreadable_head_is_refused(self):
        commit = self.init()
        (self.root / ".git/HEAD").write_text("f" * 40 + "\n")
        self.assertIn("Git cannot read this checkout's HEAD", self.archive(fails=True))
        self.assertFalse(self.capture.exists())
        (self.root / ".git/HEAD").write_text("ref: refs/heads/main\n")
        self.git("update-ref", "refs/heads/main", commit)
        shutil.rmtree(self.root / ".git")
        (self.root / ".git").symlink_to(self.work / "missing.git")
        self.assertIn("Git cannot read this checkout", self.archive(fails=True))
        self.assertFalse(self.capture.exists())

    def test_a_split_index_leaves_no_shared_index_in_the_checkout(self):
        self.init()
        self.git("config", "core.splitIndex", "true")
        self.git("config", "splitIndex.maxPercentChange", "0")
        before = {path.name for path in (self.root / ".git").iterdir()}
        self.tracked.write_text("changed\n")
        self.assertIs(self.metadata(self.archive())["localChanges"], True)
        self.assertEqual({path.name for path in (self.root / ".git").iterdir()} - before, set())

    def test_archive_modes_ignore_the_operators_tar_umask(self):
        self.init()
        self.git("config", "tar.umask", "user")
        previous = os.umask(0o077)
        try:
            data = self.archive()
        finally:
            os.umask(previous)
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as payload:
            self.assertEqual(stat.S_IMODE(payload.getmember(f"{PATHS[0]}/{self.tracked.name}").mode), 0o644)
            self.assertEqual(stat.S_IMODE(payload.getmember("subspace-installer/vm/setup.sh").mode), 0o755)

if __name__ == "__main__":
    unittest.main()
