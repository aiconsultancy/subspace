"""Check the host installers' payload archives without contacting a VM."""

import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest


REPO = Path(__file__).resolve().parents[2]
PATHS = ("subspace-installer", "subspace-api", "subspace-web", "subspace-irc", "scripts/local-stack", "agent-skills")
ORIGIN = "https://fixture-user:fixture-pass@git.example.com/team/subspace.git?token=fixture#fragment"
SANITISED = "https://git.example.com/team/subspace.git"
BSDTAR = shutil.which("bsdtar")
ORIGINS = (
    ("https://git.example.com:8443/team/subspace", "https://git.example.com:8443/team/subspace"),
    ("git@git.example.com:team/subspace.git", None),
    ("ssh://fixture-user@git.example.com:2222/team/subspace.git", None),
    ("git://git.example.com/team/subspace.git", None),
    ("http://git.example.com/team/subspace.git", None),
    ("file:///var/git/subspace.git", None),
    ("../subspace.git", None),
    ("https://git.example.com/team/subspace.git?fixture\tvalue", None),
    ("https://git.example.com/team/subspace.git\n", None),
    ("https://git.example.com/team/subspace.git\r", None),
)


class PayloadTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.work = Path(scratch.name)
        self.root = self.work / "payload"
        for path in PATHS:
            directory = self.root / path
            directory.mkdir(parents=True)
            (directory / "fixture.txt").write_text("payload\n")
        self.tracked = self.root / PATHS[0] / "fixture.txt"
        self.outside = self.root / "operator-notes.txt"
        self.outside.write_text("outside the payload\n")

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

    def archive(self, *, dry_run=False, env=None):
        command = """
set -e
source "$1"
root=$2
expected=$3
say() { :; }
vm() { [[ $* == *"$expected.new"* ]] || return 1; cat; }
send_payload ${4+"$4"}
"""
        target = "/tmp/subspace-dry-run/bootstrap" if dry_run else "/opt/subspace/bootstrap"
        result = subprocess.run(["bash", "-c", command, "fixture", str(REPO / "install.sh"), str(self.root), target,
                                 *([target] if dry_run else [])], capture_output=True, env=env)
        self.assertEqual(result.returncode, 0, result.stderr.decode(errors="replace"))
        return result.stdout

    def metadata(self, archive):
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as payload:
            self.assertEqual(payload.getnames().count("source.json"), 1)
            for path in PATHS:
                self.assertIn(f"{path}/fixture.txt", payload.getnames())
            source = payload.extractfile("source.json").read()
        self.assertNotIn(b"fixture-user", source)
        self.assertNotIn(b"fixture-pass", source)
        self.assertNotIn(b"token=", source)
        return json.loads(source)

    def test_clean_checkout_and_redacted_origin_on_real_and_dry_run_paths(self):
        commit = self.init()
        self.git("remote", "add", "origin", ORIGIN)
        for dry_run in (False, True):
            self.assertEqual(self.metadata(self.archive(dry_run=dry_run)),
                             {"repo": SANITISED, "commit": commit, "localChanges": False})

    def assert_origins(self, commit, metadata):
        for origin, expected in ORIGINS:
            with self.subTest(origin=origin):
                self.git("config", "remote.origin.url", origin)
                self.assertEqual(metadata(), {"repo": expected, "commit": commit, "localChanges": False})

    def test_only_https_origins_are_recorded(self):
        self.assert_origins(self.init(), lambda: self.metadata(self.archive()))

    def assert_payload_changes(self, commit, archive):
        expected = {"repo": None, "commit": commit, "localChanges": False}
        self.outside.write_text("changed outside the payload\n")
        self.assertEqual(self.metadata(archive()), expected)
        untracked = self.tracked.parent / "untracked fixture.txt"
        untracked.write_text("additional payload\n")
        packaged = archive()
        with tarfile.open(fileobj=io.BytesIO(packaged), mode="r:gz") as payload:
            self.assertIn(f"{PATHS[0]}/{untracked.name}", payload.getnames())
            self.assertNotIn(self.outside.name, payload.getnames())
        self.assertEqual(self.metadata(packaged), {**expected, "localChanges": True})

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
    def test_bsdtar_includes_metadata_and_payload_files(self):
        tools = self.work / "bin"
        tools.mkdir()
        (tools / "tar").symlink_to(BSDTAR)
        env = {**os.environ, "PATH": str(tools) + os.pathsep + os.environ["PATH"]}

        def archive():
            return self.archive(env=env)

        self.assertEqual(self.metadata(archive()), {"repo": None, "commit": None, "localChanges": None})
        self.assert_payload_changes(self.init(), archive)

    @unittest.skipUnless(shutil.which("pwsh"), "needs PowerShell (pwsh)")
    @unittest.skipUnless(os.name == "nt" or BSDTAR, "needs libarchive tar (Windows tar.exe or bsdtar)")
    def test_powershell_packages_the_same_metadata(self):
        script = self.work / "fixture.ps1"
        script.write_text("""
param($Installer, $FixtureRoot, $Output)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3
. $Installer
$Root = $FixtureRoot
function Say($Message) { }
function Send-VmInput($File, $Arguments) {
    Copy-Item -LiteralPath $File -Destination $Output
    return 0
}
Send-Payload '/tmp/dry-run/bootstrap'
""")
        tools = self.work / "bin"
        tools.mkdir()
        if os.name != "nt":
            (tools / "tar.exe").symlink_to(BSDTAR)
        env = {**os.environ, "PATH": str(tools) + os.pathsep + os.environ["PATH"]}
        archive = self.work / "payload.tgz"

        def packaged():
            subprocess.run(["pwsh", "-NoProfile", "-File", script, REPO / "install.ps1", self.root, archive],
                           check=True, env=env)
            return archive.read_bytes()

        def metadata():
            return self.metadata(packaged())

        self.assertEqual(metadata(), {"repo": None, "commit": None, "localChanges": None})
        commit = self.init()
        self.assert_payload_changes(commit, packaged)
        (self.tracked.parent / "untracked fixture.txt").unlink()
        self.git("remote", "add", "origin", ORIGIN)
        self.assertEqual(metadata(), {"repo": SANITISED, "commit": commit, "localChanges": False})
        self.assert_origins(commit, metadata)
        self.tracked.write_text("changed\n")
        self.git("remote", "set-url", "origin", ORIGIN)
        self.assertEqual(metadata(), {"repo": SANITISED, "commit": commit, "localChanges": True})


if __name__ == "__main__":
    unittest.main()
