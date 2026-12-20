"""Check the host installers' payload archives and remote source record without contacting a VM."""

import base64
import fcntl
import io
import json
import os
from pathlib import Path
import shlex
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest

from install_ps1_fixture import posix_install_ps1


REPO = Path(__file__).resolve().parents[2]
PATHS = ("subspace-installer", "subspace-api", "subspace-web", "subspace-irc", "scripts/local-stack", "agent-skills")
ORIGIN = "https://fixture-user:fixture-pass@git.example.com/team/subspace.git?token=fixture#fragment"
SANITISED = "https://git.example.com/team/subspace.git"
NON_ASCII_ORIGIN = "https://git.example.com/équipe/subspace.git"
BSDTAR = shutil.which("bsdtar")
ORIGINS = (
    ("https://git.example.com:8443/team/subspace", "https://git.example.com:8443/team/subspace"),
    ("https://git.example.com/team/subspace's&team.git", "https://git.example.com/team/subspace's&team.git"),
    ("git@git.example.com:team/subspace.git", None),
    ("ssh://fixture-user@git.example.com:2222/team/subspace.git", None),
    ("git://git.example.com/team/subspace.git", None),
    ("http://git.example.com/team/subspace.git", None),
    ("file:///var/git/subspace.git", None),
    ("../subspace.git", None),
    ("https://git.example.com/team/subspace.git?fixture\tvalue", None),
    ("https://git.example.com/team/subspace.git\n", None),
    ("https://git.example.com/team/subspace.git\r", None),
    (NON_ASCII_ORIGIN, None),
    ("https://josé@git.example.com/team/x.git", None),
    ("https://user name@git.example.com/team/x.git", None),
    # Both installers judge bytes: U+0085 is two bytes above 0x7F, not a C0 control, and its query is dropped.
    ("https://git.example.com/team/subspace.git?fixture=\u0085", SANITISED),
    ("https://git.example.com/team/subspace.git?fixture=\x7f", None),
)
RECEIVER = (REPO / "subspace-installer/vm/receive-payload.sh").read_text()
PACKER = REPO / "subspace-installer/pack-payload.sh"
LISTS = REPO / "subspace-installer/host-payload"
EXECUTABLES = LISTS / "executables"


def supports(command, text):
    return command[0] and text in subprocess.run(command, capture_output=True, text=True, check=False).stdout


GNU_TAR = next((path for path in (shutil.which("gtar"), "/usr/bin/tar", shutil.which("tar"))
                if path and Path(path).is_file() and supports([path, "--version"], "GNU tar")), None)
RECEIVER_TOOLS = bool(GNU_TAR and supports([shutil.which("mv"), "--help"], "-T") and shutil.which("flock"))
receiver_tools = unittest.skipUnless(RECEIVER_TOOLS, "receiver integration needs GNU tar, mv -T and flock")
REAL_MV = shutil.which("mv")


class PayloadTests(unittest.TestCase):
    def setUp(self):
        self.addCleanup(os.umask, os.umask(0o022))
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.work = Path(scratch.name)
        self.root = self.work / "payload tree"
        self.tools = self.work / "bin"
        self.tools.mkdir()
        self.home = self.work / "home"
        target = self.home / "targets/example"
        target.mkdir(parents=True)
        (target / "target.env").write_text("KIND=remote\nHOST=ops@vm.example.com\nPORT=22\nIDENTITY=\nPROXY=\n")
        (target / "known_hosts").write_text("fixture host key\n")
        self.capture = self.work / "payload.tgz"
        self.receiver = self.work / "receiver.sh"
        self.vm = self.work / "vm"
        self.installed = self.vm / "opt/subspace/bootstrap"
        self.record = self.installed / "source.json"
        self.sent_record = self.work / "sent-source.json"
        self.lock = self.vm / "run/subspace-setup.lock"
        self.lock.parent.mkdir(parents=True)
        vm_tools = self.work / "vm-bin"
        vm_tools.mkdir()
        if GNU_TAR:
            (vm_tools / "tar").symlink_to(GNU_TAR)
        (vm_tools / "chown").write_text("#!/bin/sh\nexit 0\n")
        (vm_tools / "chown").chmod(0o755)
        self.vm_path = os.pathsep.join([str(vm_tools), os.environ["PATH"]])
        fake_ssh = f"#!{sys.executable}\n" + r"""
import base64
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys

command = ' '.join(sys.argv[sys.argv.index('subspace-target') + 1:])
remote = shlex.split(command)
if remote[:4] == ['sudo', '-n', 'bash', '-c']:
    _, _, shell, dash_c, script, name, receiver, destination, encoded = remote
    assert (name, destination) == ('bash', '/opt/subspace/bootstrap')
    assert not any(c in script for c in "\r\n\"'"), 'bootstrap must survive Windows argument quoting'
    assert re.fullmatch(r'[A-Za-z0-9+/]+={0,2}', encoded), 'the source record must be one Base64 operand'
    source = base64.b64decode(encoded, validate=True)
    assert source.endswith(b'\n') and set(json.loads(source)) == {'repo', 'commit', 'localChanges'}
    code = base64.b64decode(receiver, validate=True)
    Path(os.environ['FIXTURE_RECEIVER']).write_bytes(code)
    Path(os.environ['FIXTURE_RECORD']).write_bytes(source)
    archive = sys.stdin.buffer.read()
    Path(os.environ['FIXTURE_CAPTURE']).write_bytes(archive)
    if os.environ.get('FIXTURE_PUBLISH') != 'yes':
        sys.exit(0)  # Host tests verify the wire payload without needing receiving-VM utilities.
    # Redirect the receiver's fixed system paths into the fake VM, then run its real loader.
    vm = os.environ['FIXTURE_VM']
    code = code.replace(b'/run/subspace-setup.lock', (vm + '/run/subspace-setup.lock').encode())
    result = subprocess.run([shell, dash_c, script, name, base64.b64encode(code).decode(), vm + destination, encoded], input=archive,
                            env={**os.environ, 'PATH': os.environ['FIXTURE_VM_PATH']})
    sys.exit(result.returncode)
elif 'bootstrap.setup' in command or command.endswith('subspace-setup audit'):
    pass
elif command.endswith('/root/irc/summary.env'):
    print('SUBSPACE_LOCKDOWN=0')
elif command.endswith('subspace-setup irc-server ca'):
    print('fixture CA')
else:
    sys.exit(f'Unexpected SSH command: {command}')
"""
        for name in ("ssh", "ssh.exe"):
            path = self.tools / name
            path.write_text(fake_ssh)
            path.chmod(0o755)
        for path in PATHS:
            directory = self.root / path
            directory.mkdir(parents=True)
            (directory / "fixture.txt").write_text("payload\n")
        for program in ("vm/fixture.py", "lib/fixture.py"):
            (self.root / PATHS[0] / program).parent.mkdir()
            (self.root / PATHS[0] / program).write_text("# fixture\n")
        self.setup = self.root / "subspace-installer/vm/setup.sh"
        self.setup.write_text("#!/bin/sh\nexit 0\n")
        self.setup.chmod(0o755)
        self.tracked = self.root / PATHS[0] / "fixture.txt"
        self.outside = self.root / "operator-notes.txt"
        self.outside.write_text("outside the payload\n")
        shutil.copyfile(REPO / "install.sh", self.root / "install.sh")
        (self.root / "subspace-installer/vm/receive-payload.sh").write_text(RECEIVER)
        shutil.copyfile(PACKER, self.root / "subspace-installer/pack-payload.sh")
        shutil.copytree(LISTS, self.root / "subspace-installer/host-payload", copy_function=shutil.copyfile)
        (self.root / "subspace-installer/host-payload").chmod(0o755)

    def git(self, *args, root=None):
        result = subprocess.run(["git", "-C", root or self.root, "-c", "user.name=Fixture",
                                 "-c", "user.email=fixture@example.com", *args],
                                check=True, capture_output=True, text=True)
        return result.stdout.strip()

    def init(self):
        self.git("init", "--quiet")
        self.git("add", ".")
        self.git("commit", "--quiet", "-m", "Payload fixture")
        return self.git("rev-parse", "HEAD")

    def archive(self, *, powershell=False, locale=None, fails=False, publish=False):
        self.capture.unlink(missing_ok=True)
        command = (["pwsh", "-NoProfile", "-File", str(self.work / "posix-pwsh.ps1"), str(self.root / "install.ps1")]
                   if powershell
                   else ["bash", str(self.root / "install.sh")])
        env = {**os.environ, "PATH": str(self.tools) + os.pathsep + os.environ["PATH"],
               "SUBSPACE_HOME": str(self.home), "FIXTURE_CAPTURE": str(self.capture),
               "FIXTURE_RECEIVER": str(self.receiver), "FIXTURE_RECORD": str(self.sent_record),
               "FIXTURE_VM": str(self.vm), "FIXTURE_VM_PATH": self.vm_path, "FIXTURE_PUBLISH": "yes" if publish else "no"}
        if locale is not None:
            env["LC_ALL"] = locale
        result = subprocess.run([*command, "irc-server", "--target", "example"], cwd=self.work,
                                env=env, capture_output=True, text=True, timeout=30)
        if fails:
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
            return result.stdout + result.stderr
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        if publish:
            self.assert_no_staging()
        return self.capture.read_bytes()

    def assert_no_staging(self):
        self.assertEqual({path.name for path in self.installed.parent.iterdir()}, {"bootstrap", "bootstrap.setup"})

    def metadata(self, archive):
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as payload:
            self.assertNotIn("source.json", payload.getnames())
            for path in PATHS:
                self.assertIn(f"{path}/fixture.txt", payload.getnames())
        source = self.sent_record.read_bytes()
        self.assertNotIn(b"fixture-user", source)
        self.assertNotIn(b"fixture-pass", source)
        self.assertNotIn(b"token=", source)
        return json.loads(source)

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
        self.assertIn(f"Installer payload file is not world-readable: {PATHS[0]}/{self.tracked.name}", archive(fails=True))
        self.assertFalse(self.capture.exists())

    def test_bash_snapshot_archives_and_compares_the_same_tree(self):
        self.init()
        self.assert_snapshot_cases(self.archive)

    def installed_files(self):
        return {path: path.read_bytes() for path in self.installed.rglob("*") if path.is_file()}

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

    @receiver_tools
    def test_the_receiver_replaces_the_payload_only_after_every_step(self):
        self.init()
        good = self.archive(publish=True)
        self.assertEqual(self.receiver.read_text(), RECEIVER)
        before = self.installed_files()
        record = base64.b64encode(b'{"repo":null,"commit":null,"localChanges":null}\n').decode()
        for stdin, encoded in ((good[: len(good) // 2], record), (good, "not*base64")):
            with self.subTest(stdin=len(stdin), encoded=encoded):
                result = subprocess.run(self.receiver_argv(encoded), input=stdin,
                                        capture_output=True, env={**os.environ, "PATH": self.vm_path})
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(self.installed_files(), before)
                self.assert_no_staging()

    def receiver_command(self, name):
        record = {"repo": f"https://git.example.com/team/{name}.git", "commit": None, "localChanges": None}
        encoded = base64.b64encode((json.dumps(record) + "\n").encode()).decode()
        return self.receiver_argv(encoded)

    def receiver_argv(self, encoded):
        code = RECEIVER.replace("/run/subspace-setup.lock", str(self.lock)).replace(
            "(( EUID == 0 )) || die 'Run with sudo.'", ": # fixture launcher")
        return ["bash", "-c", code, "bash", str(self.installed), encoded]

    def vm_mv(self, body):
        """Run body, which sees mv's arguments (-T -- SOURCE DEST), before each of the receiver's renames."""
        wrapper = self.work / "vm-bin/mv"
        wrapper.write_text(f"#!/bin/bash\n{body}\nexec {shlex.quote(REAL_MV)} \"$@\"\n")
        wrapper.chmod(0o755)

    def receive(self, name, archive):
        return subprocess.run(self.receiver_command(name), input=archive, capture_output=True, timeout=5,
                              env={**os.environ, "PATH": self.vm_path})

    @receiver_tools
    def test_a_failed_rename_puts_the_live_payload_back(self):
        good = self.archive(publish=True)
        before = self.installed_files()
        self.installed.with_name("bootstrap.new.stale").mkdir()
        self.vm_mv(f"[[ ${{@: -1}} != {shlex.quote(str(self.installed))} || $3 != *.new.* ]] || exit 72")
        result = self.receive("replacement", good)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b"could not move the payload", result.stderr)
        self.assertEqual(self.installed_files(), before)
        self.assert_no_staging()
        # When even the restore fails, the receiver says so, and the next run restores the aside tree first.
        self.vm_mv(f"[[ ${{@: -1}} != {shlex.quote(str(self.installed))} || ( $3 != *.new.* && $3 != *.old.* ) ]] || exit 72")
        result = self.receive("replacement", good)
        self.assertIn(b"Could not restore", result.stderr)
        self.assertFalse(self.installed.exists())
        self.vm_mv("")
        self.assertNotEqual(self.receive("again", b"not an archive").returncode, 0)
        self.assertEqual(self.installed_files(), before)
        self.assert_no_staging()

    @receiver_tools
    def test_a_hangup_between_renames_restores_the_live_payload(self):
        good = self.archive(publish=True)
        before = self.installed_files()
        self.vm_mv(f'''if [[ $3 == *.new.* && ${{@: -1}} == {shlex.quote(str(self.installed))} ]]; then
    kill -HUP "$PPID"
    exit 1
fi''')
        self.assertNotEqual(self.receive("hangup", good).returncode, 0)
        self.assertEqual(self.installed_files(), before)
        self.assert_no_staging()

    @receiver_tools
    def test_real_setup_launcher_waits_before_opening_the_promoted_tree(self):
        vm = self.setup.parent
        setup = (REPO / "subspace-installer/vm/setup.sh").read_text().replace(
            "(( EUID == 0 )) || die 'Run with sudo.'", ": # fixture setup").replace(
            ". /etc/os-release", "ID=ubuntu VERSION_ID=24.04").replace('apt-get ', 'true ')
        self.setup.write_text(setup)
        shutil.copyfile(REPO / "subspace-installer/vm/setup_inputs.py", vm / "setup_inputs.py")
        (vm / "fleet_setup.py").write_text(f'''
from pathlib import Path
import setup_inputs
with setup_inputs.lock(Path({str(self.lock)!r}), lambda: print("unexpected second lock")):
    print((Path(__file__).parents[1] / "fixture.txt").read_text().strip())
''')
        self.assertEqual(self.receive("original", self.archive()).returncode, 0)
        self.tracked.write_text("new payload\n")
        archive = self.work / "replacement.tgz"
        archive.write_bytes(self.archive())
        self.vm_mv(f'''if [[ $3 == *.new.* && ${{@: -1}} == {shlex.quote(str(self.installed))} ]]; then
    touch "$ARRIVED"
    for ((i=0; i<200; i++)); do [[ ! -e $RELEASE ]] || break; sleep .025; done
    [[ -e $RELEASE ]] || exit 73
fi''')
        arrived, release = self.work / "arrived", self.work / "release"
        with archive.open("rb") as payload, subprocess.Popen(
            self.receiver_command("replacement"), stdin=payload,
            env={**os.environ, "PATH": self.vm_path, "ARRIVED": str(arrived), "RELEASE": str(release)},
        ) as receiver:
            try:
                deadline = time.monotonic() + 4
                while not arrived.exists() and receiver.poll() is None and time.monotonic() < deadline:
                    time.sleep(.025)
                self.assertTrue(arrived.exists())
                self.assertFalse(self.installed.exists())
                with subprocess.Popen([self.installed.with_suffix(".setup")], stdout=subprocess.PIPE,
                                      stderr=subprocess.PIPE, text=True) as setup:
                    try:
                        with self.assertRaises(subprocess.TimeoutExpired):
                            setup.communicate(timeout=.2)
                    finally:
                        release.touch()
                    try:
                        stdout, stderr = setup.communicate(timeout=6)
                    except subprocess.TimeoutExpired:
                        setup.kill()
                        raise
                    self.assertEqual(setup.returncode, 0, stderr)
                    self.assertIn("waiting for another subspace-setup run", stderr)
                    self.assertNotIn("unexpected second lock", stdout)
                    self.assertIn("new payload", stdout)
            finally:
                release.touch()
            self.assertEqual(receiver.wait(timeout=6), 0)
        self.assert_no_staging()

    @receiver_tools
    def test_the_live_payload_is_whole_until_it_is_moved_aside(self):
        old = self.archive(publish=True)
        self.tracked.write_text("new payload\n")
        new = self.archive()
        seen = self.work / "seen"
        installed = shlex.quote(str(self.installed))
        self.vm_mv(f'[[ $3 != {installed} ]] || ls {installed}/subspace-installer/vm/setup.sh > {shlex.quote(str(seen))}')
        result = self.receive("new", new)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(seen.read_text().strip(), "the old tree was live until it was moved aside")
        self.assertEqual((self.installed / PATHS[0] / self.tracked.name).read_text(), "new payload\n")
        self.assert_no_staging()
        # Killed after unpacking, before the renames: the old tree stays live and the next run tidies up.
        self.vm_mv(f"[[ $3 != {installed} ]] || {{ kill -9 $PPID; exit 1; }}")
        self.receive("killed", old)
        self.assertEqual((self.installed / PATHS[0] / self.tracked.name).read_text(), "new payload\n")
        self.assertTrue((self.installed / "source.json").is_file())
        # Killed between the two renames: the next run puts the previous tree back before anything else.
        self.vm_mv("")
        self.installed.rename(self.installed.with_name("bootstrap.old.4242"))
        self.assertNotEqual(self.receive("again", b"not an archive").returncode, 0)
        self.assertEqual((self.installed / PATHS[0] / self.tracked.name).read_text(), "new payload\n")
        self.assert_no_staging()

    @receiver_tools
    def test_the_setup_lock_is_opened_safely(self):
        good = self.archive(publish=True)
        self.lock.unlink(missing_ok=True)
        self.lock.write_text("")
        self.lock.chmod(0o666)
        inode = self.lock.stat().st_ino
        result = subprocess.run(self.receiver_command("again"), input=good, capture_output=True, timeout=5,
                                env={**os.environ, "PATH": self.vm_path})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((stat.S_IMODE(self.lock.stat().st_mode), self.lock.stat().st_ino), (0o600, inode))
        self.lock.unlink()
        self.lock.symlink_to(self.work / "elsewhere.lock")
        result = subprocess.run(self.receiver_command("linked"), input=good, capture_output=True, timeout=5,
                                env={**os.environ, "PATH": self.vm_path})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b"is a symbolic link", result.stderr)
        self.assertFalse((self.work / "elsewhere.lock").exists())
        self.assertIn("/again.git", json.loads(self.record.read_text())["repo"])

    @receiver_tools
    def test_receiver_serialises_overlapping_promotions(self):
        first_payload = self.archive(publish=True)
        self.tracked.write_text("second payload\n")
        second_payload = self.archive()
        first_archive = self.work / "first.tgz"
        first_archive.write_bytes(first_payload)
        self.vm_mv(f'''if [[ $3 == {shlex.quote(str(self.installed))} && ${{HOLD:-}} == yes ]]; then
    touch "$ARRIVED"
    for ((i=0; i<200; i++)); do [[ ! -e $RELEASE ]] || break; sleep .025; done
    [[ -e $RELEASE ]] || exit 73
fi''')
        arrived, release = self.work / "arrived", self.work / "release"
        env = {**os.environ, "PATH": self.vm_path}
        with first_archive.open("rb") as archive, subprocess.Popen(
            self.receiver_command("first"), stdin=archive,
            env={**env, "HOLD": "yes", "ARRIVED": str(arrived), "RELEASE": str(release)},
        ) as first:
            try:
                deadline = time.monotonic() + 4
                while not arrived.exists() and first.poll() is None and time.monotonic() < deadline:
                    time.sleep(.025)
                self.assertTrue(arrived.exists(), "first promotion reached its renames")
                # The destination stays unchanged by the second job until the first releases its lock.
                with subprocess.Popen(self.receiver_command("second"), stdin=subprocess.PIPE, env=env) as second:
                    try:
                        with self.assertRaises(subprocess.TimeoutExpired):
                            second.communicate(second_payload, timeout=.2)
                    finally:
                        release.touch()
                    second.communicate(timeout=6)
                    self.assertEqual(second.returncode, 0)
            finally:
                release.touch()
            self.assertEqual(first.wait(timeout=6), 0)
        self.assertEqual((self.installed / PATHS[0] / self.tracked.name).read_text(), "second payload\n")
        self.assertIn("/second.git", json.loads(self.record.read_text())["repo"])
        self.assert_no_staging()

    @receiver_tools
    def test_locked_setup_reader_sees_the_old_payload_and_record_until_it_releases(self):
        self.archive(publish=True)
        before = self.installed_files()
        self.tracked.write_text("new payload\n")
        self.archive()
        with self.lock.open("rb") as lock, self.capture.open("rb") as archive:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with subprocess.Popen(self.receiver_command("replacement"), stdin=archive, stderr=subprocess.PIPE,
                                  env={**os.environ, "PATH": self.vm_path}) as receiver:
                try:
                    with self.assertRaises(subprocess.TimeoutExpired):
                        receiver.wait(timeout=.2)
                    self.assertEqual(self.installed_files(), before)
                    self.assert_no_staging()
                finally:
                    fcntl.flock(lock, fcntl.LOCK_UN)
                self.assertEqual(receiver.wait(timeout=6), 0)
                self.assertIn(b"waiting for another subspace-setup run on this VM to finish", receiver.stderr.read())
        self.assertEqual((self.installed / PATHS[0] / self.tracked.name).read_text(), "new payload\n")
        self.assertIn("/replacement.git", json.loads(self.record.read_text())["repo"])

    @receiver_tools
    def test_receiver_refuses_a_payload_without_an_executable_entry_point(self):
        self.archive(publish=True)
        before = self.installed_files()
        for missing in (False, True):
            with self.subTest(missing=missing):
                if missing:
                    self.setup.unlink()
                else:
                    self.setup.chmod(0o644)
                self.assertIn("the payload has no executable subspace-installer/vm/setup.sh",
                              self.archive(publish=True, fails=True))
                self.assertEqual(self.installed_files(), before)
                self.assert_no_staging()

    @receiver_tools
    def test_a_private_file_in_a_posix_release_is_never_sent(self):
        private = self.tracked.with_suffix(".sh")
        private.write_text("# fixture\n")
        private.chmod(0o600)
        self.assertIn("not world-readable", self.archive(fails=True))
        self.assertFalse(self.capture.exists())

    @receiver_tools
    def test_receiver_runs_the_archived_script_after_the_worktree_changes(self):
        self.init()
        script = self.root / "subspace-installer/vm/receive-payload.sh"
        git = shlex.quote(shutil.which("git"))
        shim = self.tools / "git"
        shim.write_text(f'''#!/bin/sh
for arg do
    if [ "$arg" = archive ]; then
        {git} "$@" || exit $?
        printf 'exit 71\\n' > {shlex.quote(str(script))}
        exit 0
    fi
done
exec {git} "$@"
''')
        shim.chmod(0o755)
        self.archive(publish=True)
        self.assertEqual(script.read_text(), "exit 71\n")
        self.assertEqual(self.receiver.read_text(), RECEIVER)
        self.assertTrue(self.record.is_file())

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
        (self.tools / "tar.exe").symlink_to(BSDTAR)
        posix_install_ps1(REPO / "install.ps1", self.root / "install.ps1")
        # Start-Process reads redirected stdin as text on POSIX. Emulate Windows' binary stdin handle;
        # keep the installer's CLI, SSH argument construction and fake SSH process in the test path.
        (self.work / "posix-pwsh.ps1").write_text(r"""
param([string]$Installer)
# Decode native output as Windows PowerShell can, turning each byte it cannot map into '?'.
[Console]::OutputEncoding = [Text.Encoding]::ASCII
function Start-Process {
    param($FilePath, $ArgumentList, $RedirectStandardInput, [switch]$NoNewWindow, [switch]$Wait, [switch]$PassThru)
    if (-not $RedirectStandardInput) {
        return (Microsoft.PowerShell.Management\Start-Process @PSBoundParameters)
    }
    $start = [Diagnostics.ProcessStartInfo]::new($FilePath, ($ArgumentList -join ' '))
    $start.UseShellExecute = $false
    $start.RedirectStandardInput = $true
    $process = [Diagnostics.Process]::Start($start)
    try {
        $inputFile = [IO.File]::OpenRead($RedirectStandardInput)
        try { $inputFile.CopyTo($process.StandardInput.BaseStream) } finally { $inputFile.Dispose() }
        $process.StandardInput.Close()
        $process.WaitForExit()
        return [pscustomobject]@{ ExitCode = $process.ExitCode }
    } finally { $process.Dispose() }
}
& $Installer @args
exit $LASTEXITCODE
""")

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
        self.assertEqual(self.receiver.read_text(), RECEIVER, "both installers send the same receiver")
        self.tracked.write_text("payload\n")
        self.git("remote", "remove", "origin")
        self.assert_hidden_changes(commit, packaged)
        self.assert_snapshot_cases(packaged, shim_git=False)
        self.tracked.chmod(0o644)
        self.assert_windows_checkout_modes(packaged)
        # A release on Windows: tar.exe loses executable bits, and the files the VM runs keep theirs. The archive is
        # checked on the host; it is published only where the Linux receiver's tools are.
        shutil.rmtree(self.root / ".git")
        self.setup.chmod(0o644)
        with tarfile.open(fileobj=io.BytesIO(packaged()), mode="r:gz") as payload:
            entries = [member for member in payload.getmembers() if member.name == "subspace-installer/vm/setup.sh"]
            self.assertTrue(entries[-1].mode & 0o111, "the last entry, which the VM keeps, is executable")
        self.assertEqual(json.loads(self.sent_record.read_text()), {"repo": None, "commit": None, "localChanges": None})
        if RECEIVER_TOOLS:
            packaged(publish=True)
            self.assertTrue((self.installed / "subspace-installer/vm/setup.sh").stat().st_mode & 0o111)
            self.assertFalse((self.installed / PATHS[0] / self.tracked.name).stat().st_mode & 0o111)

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

    def test_the_executables_list_names_files_git_keeps_executable(self):
        listed = [line for line in EXECUTABLES.read_text().splitlines() if line and not line.startswith("#")]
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
        self.assertIn(f"Installer payload file is not world-readable: {PATHS[0]}/{self.tracked.name}",
                      self.archive(fails=True))

    def test_a_readable_file_under_a_private_directory_is_never_sent(self):
        directory = self.tracked.parent / "private-dir"
        directory.mkdir(mode=0o700)
        (directory / "mode-644").write_text("Fixture.\n")
        for git in (False, True):
            with self.subTest(git=git):
                if git:
                    self.init()
                self.assertIn("not world-readable", self.archive(fails=True))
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
        for name in ("sh", "tar", "gzip", "sed", "grep", "cat", "tr", "head", "xargs", "find", "uname", "mktemp", "rm", "mv"):
            if shutil.which(name):
                (tools / name).symlink_to(shutil.which(name))
        out = self.work / "packed"
        out.mkdir()

        def pack(path):
            return subprocess.run([shutil.which("sh"), str(PACKER), str(out)], cwd=self.root, capture_output=True,
                                  text=True, env={**os.environ, "PATH": path})

        result = pack(str(tools))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("This is a Git checkout, and Git is not installed. Fix that, install full Git", result.stderr)
        self.assertIn("or install from a clean release archive", result.stderr)
        # A .git Git refuses: Git's own message, then the same instructions.
        (self.root / ".git").rename(self.work / "saved.git")
        (self.root / ".git").write_text(f"gitdir: {self.work / 'missing'}\n")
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

    def test_roots_keeps_an_unterminated_final_line(self):
        roots = self.root / "subspace-installer/host-payload/roots"
        roots.write_text("\n".join(PATHS))
        self.metadata(self.archive())
        commit = self.init()
        self.assertEqual(self.metadata(self.archive())["commit"], commit)

    def test_missing_or_partially_read_excludes_send_nothing(self):
        excludes = self.root / "subspace-installer/host-payload/excludes"
        excludes.unlink()
        self.assertIn("Could not read the payload excludes list", self.archive(fails=True))
        self.assertFalse(self.capture.exists())
        excludes.write_text("fail-this-read\n")
        tr = self.tools / "tr"
        tr.write_text(f'''#!/bin/sh
input=$(cat)
case $input in fail-this-read) printf 'node_modules\\n'; exit 1 ;; esac
printf '%s\\n' "$input" | {shlex.quote(shutil.which("tr"))} "$@"
''')
        tr.chmod(0o755)
        self.assertIn("Could not read the payload excludes list", self.archive(fails=True))
        self.assertFalse(self.capture.exists())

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
