"""Check the host installers' payload archives and remote source record without contacting a VM."""

import base64
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import re
import tempfile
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
    # Both installers judge bytes: U+0085 is two bytes above 0x7F, not a C0 control, and its query is dropped.
    ("https://git.example.com/team/subspace.git?fixture=\u0085", SANITISED),
    ("https://git.example.com/team/subspace.git?fixture=\x7f", None),
)
RECEIVER = re.search(r"^PAYLOAD_RECEIVER='(.*)'$", (REPO / "install.sh").read_text(), re.M).group(1)


class PayloadTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.work = Path(scratch.name)
        self.root = self.work / "payload"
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
        vm_tools = self.work / "vm-bin"
        vm_tools.mkdir()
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
import shutil
import subprocess
import sys

command = ' '.join(sys.argv[1:])
if 'mktemp -d $1.new.' in command:
    # Parse the remote command as the VM's login shell would: one sh -c script, then its three operands.
    sudo, flag, shell, dash_c, script, name, destination, encoded = shlex.split(command[command.index('sudo '):])
    assert (sudo, flag, shell, dash_c, name, destination) == ('sudo', '-n', 'sh', '-c', 'sh', '/opt/subspace/bootstrap')
    assert re.fullmatch(r'[A-Za-z0-9+/]+={0,2}', encoded), 'the source record must be one Base64 operand'
    source = base64.b64decode(encoded, validate=True)
    assert source.endswith(b'\n') and set(json.loads(source)) == {'repo', 'commit', 'localChanges'}
    Path(os.environ['FIXTURE_RECEIVER']).write_text(script)
    archive = sys.stdin.buffer.read()
    Path(os.environ['FIXTURE_CAPTURE']).write_bytes(archive)
    # Run the receiver itself against the fixture VM's root, with the VM's GNU tar and a chown that needs no root.
    vm = os.environ['FIXTURE_VM']
    result = subprocess.run(['sh', '-c', script, 'sh', vm + destination, encoded], input=archive,
                            env={**os.environ, 'PATH': os.environ['FIXTURE_VM_PATH']})
    sys.exit(result.returncode)
elif '/subspace-installer/vm/setup.sh' in command or command.endswith('subspace-setup audit'):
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
        self.tracked = self.root / PATHS[0] / "fixture.txt"
        self.outside = self.root / "operator-notes.txt"
        self.outside.write_text("outside the payload\n")
        shutil.copyfile(REPO / "install.sh", self.root / "install.sh")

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

    def archive(self, *, powershell=False, locale=None, fails=False):
        self.capture.unlink(missing_ok=True)
        command = (["pwsh", "-NoProfile", "-File", str(self.work / "posix-pwsh.ps1"), str(self.root / "install.ps1")]
                   if powershell
                   else ["bash", str(self.root / "install.sh")])
        env = {**os.environ, "PATH": str(self.tools) + os.pathsep + os.environ["PATH"],
               "SUBSPACE_HOME": str(self.home), "FIXTURE_CAPTURE": str(self.capture),
               "FIXTURE_RECEIVER": str(self.receiver), "FIXTURE_VM": str(self.vm), "FIXTURE_VM_PATH": self.vm_path}
        if locale is not None:
            env["LC_ALL"] = locale
        result = subprocess.run([*command, "irc-server", "--target", "example"], cwd=self.work,
                                env=env, capture_output=True, text=True, timeout=30)
        if fails:
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
            return None
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual([path.name for path in self.installed.parent.iterdir()], ["bootstrap"], "no staging left")
        return self.capture.read_bytes()

    def metadata(self, archive):
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as payload:
            self.assertNotIn("source.json", payload.getnames())
            for path in PATHS:
                self.assertIn(f"{path}/fixture.txt", payload.getnames())
        source = self.record.read_bytes()
        self.assertNotIn(b"fixture-user", source)
        self.assertNotIn(b"fixture-pass", source)
        self.assertNotIn(b"token=", source)
        return json.loads(source)

    def test_clean_checkout_and_redacted_origin(self):
        commit = self.init()
        self.git("remote", "add", "origin", ORIGIN)
        self.assertEqual(self.metadata(self.archive()), {"repo": SANITISED, "commit": commit, "localChanges": False})

    def assert_unborn_checkout(self, archive):
        self.git("init", "--quiet")
        self.git("remote", "add", "origin", ORIGIN)
        # A Git checkout honours .gitignore even before its first commit, unlike the release archive path.
        (self.root / ".gitignore").write_text("ignored.fixture\n")
        (self.tracked.parent / "ignored.fixture").write_text("not shipped\n")
        packaged = archive()
        with tarfile.open(fileobj=io.BytesIO(packaged), mode="r:gz") as payload:
            self.assertNotIn(f"{PATHS[0]}/ignored.fixture", payload.getnames())
        self.assertEqual(self.metadata(packaged), {"repo": None, "commit": None, "localChanges": None})

    def test_unborn_checkout_uses_git_file_selection_and_records_nulls(self):
        self.assert_unborn_checkout(self.archive)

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

    def installed_files(self):
        return {path: path.read_bytes() for path in self.installed.rglob("*") if path.is_file()}

    def assert_failed_producer_changes_nothing(self, archive, name, real):
        archive()
        before = self.installed_files()
        self.assertIn(self.record, before)
        # A tar that writes a complete, readable archive and then reports failure.
        wrapper = self.tools / name
        wrapper.unlink(missing_ok=True)
        wrapper.write_text(f"#!/bin/sh\n'{real}' \"$@\"\nexit 3\n")
        wrapper.chmod(0o755)
        self.tracked.write_text("never installed\n")
        archive(fails=True)
        self.assertFalse(self.capture.exists(), "nothing reaches the VM")
        self.assertEqual(self.installed_files(), before)
        self.assertEqual([path.name for path in self.installed.parent.iterdir()], ["bootstrap"])

    def test_a_failed_tar_leaves_the_installed_payload_and_record(self):
        self.init()
        self.assert_failed_producer_changes_nothing(self.archive, "tar", shutil.which("tar"))

    def test_the_receiver_replaces_the_payload_only_after_every_step(self):
        self.init()
        good = self.archive()
        self.assertEqual(self.receiver.read_text(), RECEIVER)
        before = self.installed_files()
        record = base64.b64encode(b'{"repo":null,"commit":null,"localChanges":null}\n').decode()
        for stdin, encoded in ((good[: len(good) // 2], record), (good, "not*base64")):
            with self.subTest(stdin=len(stdin), encoded=encoded):
                result = subprocess.run(["sh", "-c", RECEIVER, "sh", str(self.installed), encoded], input=stdin,
                                        capture_output=True, env={**os.environ, "PATH": self.vm_path})
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(self.installed_files(), before)
                self.assertEqual([path.name for path in self.installed.parent.iterdir()], ["bootstrap"])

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
        self.git("add", "payload", root=self.work)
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
        self.assert_unborn_checkout(packaged)
        commit = self.init()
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
        self.assert_failed_producer_changes_nothing(packaged, "tar.exe", BSDTAR)


if __name__ == "__main__":
    unittest.main()
