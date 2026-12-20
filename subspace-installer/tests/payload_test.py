"""Check the host installers' payload archives and remote source record without contacting a VM."""

from inspect import getsource
import io
import json
import os
import re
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
LAUNCHER = (REPO / "subspace-installer/vm/setup-launcher.sh").read_text()
PACKER = REPO / "subspace-installer/pack-payload.sh"
PS_PACKER = PACKER.with_suffix(".ps1")
LISTS = REPO / "subspace-installer/host-payload"
EXECUTABLES = LISTS / "executables"
sys.path.insert(0, str(REPO / "subspace-installer/lib"))
from payload import list_lines, parse as parse_manifest, payload_text


def patched(text, replacements):
    for old, new in replacements.items():
        assert old in text, f"Fixture pattern did not match: {old!r}"
        text = text.replace(old, new)
    return text


def listed_paths(path):
    return [line for _, line in list_lines(path.read_bytes().decode("utf-8"))]


def run_by_path():
    """The receiver's list of what the VM runs by path from the tree, so needs its execute bit."""
    words = re.search(r"(?ms)^run_by_path=\((.*?)\)$", RECEIVER).group(1).split()
    return {f"subspace-installer/{word}" for word in words}


def contract_paths():
    """What the receiver requires of a payload: the manifest's required rows, the required list and its run-by-path
    list, never the Windows mode list (host-payload/executables)."""
    listing = payload_text(None, REPO / "subspace-installer")
    required = {f"subspace-installer/{source}" for source, _, _, optional in parse_manifest(listing) if not optional}
    return required.union(listed_paths(LISTS / "required"), run_by_path())


def seed_contract(root):
    """Use the real payload manifest, with harmless stand-ins for the files this fixture doesn't run, and the files
    the Windows mode list names, which PowerShell's packer marks executable."""
    listing = payload_text(None, REPO / "subspace-installer")
    executables = set(listed_paths(EXECUTABLES)) | run_by_path()
    for name in contract_paths() | executables:
        path = root / name
        if name.endswith("/"):
            path.mkdir(parents=True, exist_ok=True)
            path = path / "build-input.fixture"
        path.parent.mkdir(parents=True, exist_ok=True)
        if not path.exists():
            path.write_text("# fixture\n")
    (root / "subspace-installer/lib/payload.list").write_text(listing)
    for name in executables:
        path = root / name
        if path.is_file():
            path.chmod(0o755)


def supports(command, text):
    return command[0] and text in subprocess.run(command, capture_output=True, text=True, check=False).stdout


GNU_TAR = next((path for path in (shutil.which("gtar"), "/usr/bin/tar", shutil.which("tar"))
                if path and Path(path).is_file() and supports([path, "--version"], "GNU tar")), None)
RECEIVER_TOOLS = bool(GNU_TAR and supports([shutil.which("mv"), "--help"], "-T") and shutil.which("flock"))
receiver_tools = unittest.skipUnless(RECEIVER_TOOLS, "receiver integration needs GNU tar, mv -T and flock")
REAL_MV = shutil.which("mv")


class PayloadFixture(unittest.TestCase):
    """A host checkout of the payload, the fake SSH that receives it, and a fake VM to publish it in."""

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
        self.results = self.work / "fixture-result.tgz"
        with tarfile.open(self.results, "w:gz") as result:
            for name, data in (("summary.env", b"SUBSPACE_LOCKDOWN=0\n"), ("ca.pem", b"fixture CA\n"),
                               ("audit.txt", b"fixture audit\n"), ("audit.exit", b"0\n")):
                entry = tarfile.TarInfo(name)
                entry.size = len(data)
                result.addfile(entry, io.BytesIO(data))
        self.lock = self.vm / "run/subspace-setup.lock"
        self.lock.parent.mkdir(parents=True)
        vm_tools = self.work / "vm-bin"
        vm_tools.mkdir()
        if GNU_TAR:
            (vm_tools / "tar").symlink_to(GNU_TAR)
        (vm_tools / "chown").write_text("#!/bin/sh\nexit 0\n")
        (vm_tools / "chown").chmod(0o755)
        self.vm_path = os.pathsep.join([str(vm_tools), os.environ["PATH"]])
        fake_ssh = f"#!{sys.executable}\n" + getsource(patched) + r"""
import base64
import json
import os
import re
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import time

host = next(index for index, arg in enumerate(sys.argv) if arg == 'subspace-target' or arg.startswith('lima-'))
command = ' '.join(sys.argv[host + 1:])
remote = shlex.split(command)
# A control master may outlive the installer: no ssh may hold the target's run lock.
held = [os.readlink(f'/proc/self/fd/{fd}') for fd in os.listdir('/proc/self/fd') if fd.isdecimal()
        and os.path.exists(f'/proc/self/fd/{fd}')]
assert not any(path.endswith('/run.lock') for path in held), f'ssh was given the target lock: {held}'
if '-O' in sys.argv or remote == ['true']:
    pass  # A control command for the shared connection, or a reachability check.
elif remote[:5] == ['sudo', '-n', 'subspace-setup', 'lockdown', 'status']:
    confirmed = Path(os.environ['FIXTURE_VM']) / 'lockdown-confirmed'
    print('firewall: loaded\nboot: confirmed (ID fixture-id)' if confirmed.exists() else 'PENDING')
elif remote[:5] == ['sudo', '-n', 'subspace-setup', 'lockdown', 'confirm']:
    assert remote[5:] == ['fixture-id'], remote
    (Path(os.environ['FIXTURE_VM']) / 'lockdown-confirmed').touch()
elif remote[:3] == ['sudo', '-n', 'mktemp']:
    vm = Path(os.environ['FIXTURE_VM'])
    (vm / 'root').mkdir(exist_ok=True)
    run = Path(subprocess.check_output(['mktemp', '-d', vm / 'root/subspace-setup-run.XXXXXXXX'], text=True).strip())
    print('/' + str(run.relative_to(vm)))
elif remote[:4] == ['sudo', '-n', 'rm', '-rf']:
    for path in remote[4:]:
        shutil.rmtree(os.environ['FIXTURE_VM'] + path)
elif remote[:4] == ['sudo', '-n', 'sh', '-c'] and (spool := re.fullmatch(r'umask 077(?:;| &&) cat > (/root/[^ ]+)', remote[4])):
    target = Path(os.environ['FIXTURE_VM'] + spool[1])
    data = sys.stdin.buffer.read()
    if target.name == 'payload.tgz':
        if marker := os.environ.get('FIXTURE_SPOOL_STARTED'):
            Path(marker).touch()
            deadline = time.monotonic() + 8
            while not Path(os.environ['FIXTURE_SPOOL_RELEASE']).exists() and time.monotonic() < deadline:
                time.sleep(.025)
            assert Path(os.environ['FIXTURE_SPOOL_RELEASE']).exists()
        Path(os.environ['FIXTURE_CAPTURE']).write_bytes(data)
    elif target.name == 'source.json':
        assert data.endswith(b'\n') and set(json.loads(data)) == {'repo', 'commit', 'localChanges'}
        Path(os.environ['FIXTURE_RECORD']).write_bytes(data)
    elif target.name == 'receiver.sh':
        Path(os.environ['FIXTURE_RECEIVER']).write_bytes(data)
    target.write_bytes(data)
elif remote[:3] == ['sudo', '-n', 'bash'] and remote[3].endswith('/receiver.sh'):
    receiver, upload, separator, *args = remote[3:]
    assert receiver == upload + '/receiver.sh' and separator == '--'
    if record := os.environ.get('FIXTURE_SETUP_ARGS'):
        Path(record).write_text(' '.join(args))
    vm = os.environ['FIXTURE_VM']
    if os.environ.get('FIXTURE_PUBLISH') != 'yes':
        shutil.copyfile(os.environ['FIXTURE_RESULTS'], vm + upload + '/result.tgz')
        sys.exit(0)
    # Redirect the receiver's fixed system paths into the fake VM, then run the uploaded copy.
    code = patched(Path(vm + receiver).read_bytes(),
                   {path: vm.encode() + path for path in (b'/run/subspace-setup.lock', b'/usr/local/sbin/subspace-setup',
                                                          b'/opt/subspace/bootstrap')})
    Path(vm + receiver).write_bytes(code)
    result = subprocess.run(['bash', vm + receiver, vm + upload, separator, *args],
                            env={**os.environ, 'PATH': os.environ['FIXTURE_VM_PATH']})
    sys.exit(result.returncode)
elif remote[:3] in (['sudo', '-n', 'cat'], ['sudo', '-n', 'base64']) and remote[-1].endswith('/result.tgz'):
    result = Path(os.environ['FIXTURE_VM'] + remote[-1]).read_bytes()
    sys.stdout.buffer.write(base64.b64encode(result) if remote[2] == 'base64' else result)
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
        self.setup.write_text(f'#!/bin/sh\ncp {shlex.quote(str(self.results))} "$SUBSPACE_SETUP_UPLOAD/result.tgz"\n')
        self.setup.chmod(0o755)
        # The rest of the payload contract (vm/setup-launcher.sh): the real lock handoff, and a launcher that takes
        # the fake VM's lock without root.
        vm = self.setup.parent
        shutil.copyfile(REPO / "subspace-installer/vm/setup_inputs.py", vm / "setup_inputs.py")
        seed_contract(self.root)
        self.public = self.vm / "usr/local/sbin/subspace-setup"
        self.public.parent.mkdir(parents=True)
        self.lockdown = self.public.with_name("subspace-lockdown")
        self.lockdown.write_text('#!/bin/sh\n[ ! -e /proc/$$/fd/8 ] && printf "stable lockdown %s\\n" "$1"\n')
        self.lockdown.chmod(0o755)
        fleetctl = self.vm / "fleetctl-fixture"
        fleetctl.write_text('#!/bin/sh\nprintf "stable fleetctl %s\\n" "$1"\n')
        fleetctl.chmod(0o755)
        self.providers = self.vm / "opt/subspace-fleet/lib/providers.sh"
        self.providers.parent.mkdir(parents=True)
        self.providers.write_text('#!/bin/sh\n[ -z "${SUBSPACE_SETUP_LOCK_FD+x}" ] && printf "stable providers %s\\n" "$1"\n')
        self.providers.chmod(0o755)
        (vm / "setup-launcher.sh").write_text(patched(LAUNCHER, {
            "/run/subspace-setup.lock": str(self.lock), "/usr/local/sbin/subspace-lockdown": str(self.lockdown),
            "/usr/local/bin/subspace-fleetctl": str(fleetctl), "/opt/subspace-fleet/lib/providers.sh": str(self.providers),
            "systemctl --no-pager": "true --no-pager", "/root/fleet/summary.env": str(self.vm / "fleet-summary.env"),
            "/root/irc/summary.env": str(self.vm / "irc-summary.env"),
            "(( EUID == 0 )) || die 'Run with sudo.'": ": # fixture launcher"}))
        (vm / "setup-launcher.sh").chmod(0o755)
        self.tracked = self.root / PATHS[0] / "fixture.txt"
        self.outside = self.root / "operator-notes.txt"
        self.outside.write_text("outside the payload\n")
        shutil.copyfile(REPO / "install.sh", self.root / "install.sh")
        (self.root / "subspace-installer/vm/receive-payload.sh").write_text(RECEIVER)
        packer = self.root / "subspace-installer/pack-payload.sh"
        shutil.copyfile(PACKER, packer)
        packer.chmod(0o755)
        shutil.copyfile(PS_PACKER, packer.with_suffix(".ps1"))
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
        command, env = self.archive_command(powershell=powershell, locale=locale, publish=publish)
        result = subprocess.run(command, cwd=self.work, env=env, capture_output=True, text=True, timeout=30)
        if fails:
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
            return result.stdout + result.stderr
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        if publish:
            self.assert_no_staging()
        return self.capture.read_bytes()

    def archive_command(self, *, powershell=False, locale=None, publish=False):
        command = (["pwsh", "-NoProfile", "-File", str(self.work / "posix-pwsh.ps1"), str(self.root / "install.ps1")]
                   if powershell
                   else ["bash", str(self.root / "install.sh")])
        env = {**os.environ, "PATH": str(self.tools) + os.pathsep + os.environ["PATH"],
               "SUBSPACE_HOME": str(self.home), "FIXTURE_CAPTURE": str(self.capture),
               "FIXTURE_RECEIVER": str(self.receiver), "FIXTURE_RECORD": str(self.sent_record),
               "FIXTURE_VM": str(self.vm), "FIXTURE_VM_PATH": self.vm_path, "FIXTURE_RESULTS": str(self.results),
               "FIXTURE_PUBLISH": "yes" if publish else "no"}
        if locale is not None:
            env["LC_ALL"] = locale
        return [*command, "irc-server", "--target", "example"], env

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

    def installed_files(self):
        return {path: path.read_bytes() for path in self.installed.rglob("*") if path.is_file()}

    def receiver_command(self, name, archive, mode="install", dest=None, args=None, upload=None):
        record = {"repo": f"https://git.example.com/team/{name}.git", "commit": None, "localChanges": None}
        return self.receiver_argv(json.dumps(record).encode() + b"\n", archive, mode, dest, args, upload)

    def receiver_argv(self, record, archive, mode="install", dest=None, args=None, upload=None):
        """Spool the archive outside the lock and return the foreground receiver command."""
        code = patched(RECEIVER, {"/run/subspace-setup.lock": str(self.lock),
                                  "/usr/local/sbin/subspace-setup": str(self.public),
                                  "payload_dir=/opt/subspace/bootstrap": f"payload_dir={shlex.quote(str(self.installed))}"})
        if upload is None:
            upload = dest.parent if mode == "dry-run" else Path(tempfile.mkdtemp(dir=self.work))
        (upload / "payload.tgz").write_bytes(archive)
        if record is not None:
            (upload / "source.json").write_bytes(record)
        if args is None:
            args = ["setup", "--dry-run"] if mode == "dry-run" else ["setup"]
        (upload / "receiver.sh").write_text(code)
        return ["bash", str(upload / "receiver.sh"), str(upload), "--", *args]

    def vm_mv(self, body):
        """Run body, which sees mv's arguments (-T -- SOURCE DEST), before each of the receiver's renames."""
        wrapper = self.work / "vm-bin/mv"
        wrapper.write_text(f"#!/bin/bash\n{body}\nexec {shlex.quote(REAL_MV)} \"$@\"\n")
        wrapper.chmod(0o755)

    def receive(self, name, archive, mode="install", dest=None):
        return subprocess.run(self.receiver_command(name, archive, mode, dest), capture_output=True, timeout=5,
                              env={**os.environ, "PATH": self.vm_path})


class PayloadTests(PayloadFixture):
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
    def test_a_private_file_in_a_posix_release_is_never_sent(self):
        private = self.tracked.with_suffix(".sh")
        private.write_text("# fixture\n")
        private.chmod(0o600)
        self.assertIn("not world-readable", self.archive(fails=True))
        self.assertFalse(self.capture.exists())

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
        self.git("init", "--quiet", root=self.work)
        self.git("add", self.root.name, root=self.work)
        self.git("commit", "--quiet", "-m", "Unrelated repository", root=self.work)
        self.git("remote", "add", "origin", ORIGIN, root=self.work)
        (self.tracked.parent / ".env").write_text("FIXTURE=not-shipped\n")
        with tarfile.open(fileobj=io.BytesIO(self.archive()), mode="r:gz") as payload:
            self.assertNotIn(f"{PATHS[0]}/.env", payload.getnames())
        self.assertEqual(self.metadata(self.archive()), expected)

    def powershell_host(self):
        """install.ps1 on this POSIX host, through the POSIX SSH fixture and bsdtar as tar.exe."""
        (self.tools / "tar.exe").symlink_to(BSDTAR)
        posix_install_ps1(REPO / "install.ps1", self.root / "install.ps1")
        # Start-Process reads redirected stdin as text on POSIX. Emulate Windows' binary stdin handle;
        # keep the installer's CLI, SSH argument construction and fake SSH process in the test path.
        (self.work / "posix-pwsh.ps1").write_text(r"""
param([string]$Installer)
# Decode native output as Windows PowerShell can, turning each byte it cannot map into '?'.
[Console]::OutputEncoding = [Text.Encoding]::ASCII
function Start-Process {
    param($FilePath, $ArgumentList, $RedirectStandardInput, $RedirectStandardOutput, [switch]$NoNewWindow, [switch]$Wait, [switch]$PassThru)
    if (-not $RedirectStandardInput) {
        return (Microsoft.PowerShell.Management\Start-Process @PSBoundParameters)
    }
    $start = [Diagnostics.ProcessStartInfo]::new($FilePath, ($ArgumentList -join ' '))
    $start.UseShellExecute = $false
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = [bool]$RedirectStandardOutput
    $process = [Diagnostics.Process]::Start($start)
    try {
        if ($RedirectStandardOutput) { $output = $process.StandardOutput.ReadToEndAsync() }
        $inputFile = [IO.File]::OpenRead($RedirectStandardInput)
        try { $inputFile.CopyTo($process.StandardInput.BaseStream) } finally { $inputFile.Dispose() }
        $process.StandardInput.Close()
        $process.WaitForExit()
        if ($RedirectStandardOutput) { [IO.File]::WriteAllText($RedirectStandardOutput, $output.GetAwaiter().GetResult()) }
        return [pscustomobject]@{ ExitCode = $process.ExitCode }
    } finally { $process.Dispose() }
}
& $Installer @args
exit $LASTEXITCODE
""")

    def results_bundle(self, files):
        """The fixture setup's results: these files, by name."""
        with tarfile.open(self.results, "w:gz") as result:
            for name, text in files.items():
                entry = tarfile.TarInfo(name)
                entry.size = len(text.encode())
                result.addfile(entry, io.BytesIO(text.encode()))

    def test_a_failed_artifact_is_reported_after_the_lockdown_is_confirmed(self):
        # Setup finished, but could not gather the shared IRC server's CA: both hosts confirm the lockdown first,
        # then report the artifact, and finish nothing from the results.
        self.results_bundle({"summary.env": "SUBSPACE_LOCKDOWN=1\nSUBSPACE_LOCKDOWN_ID=fixture-id\n",
                             "audit.txt": "fixture audit\n", "audit.exit": "0\n",
                             "artifact-errors.txt": "ca.pem: fixture CA unavailable\n"})
        for powershell in (False, True):
            if powershell and not (shutil.which("pwsh") and BSDTAR):
                continue
            with self.subTest(powershell=powershell):
                if powershell:
                    self.powershell_host()
                (self.vm / "lockdown-confirmed").unlink(missing_ok=True)
                (self.home / "targets/example/ca.pem").unlink(missing_ok=True)
                command, env = self.archive_command(powershell=powershell)
                run = subprocess.run(command, cwd=self.work, env=env, capture_output=True, text=True, timeout=60)
                self.assertNotEqual(run.returncode, 0)
                self.assertTrue((self.vm / "lockdown-confirmed").exists(), run.stdout + run.stderr)
                self.assertIn("ca.pem: fixture CA unavailable", run.stdout + run.stderr)
                self.assertIn("the lockdown is confirmed, but it could not gather", run.stdout + run.stderr)
                self.assertFalse((self.home / "targets/example/ca.pem").exists())
                self.assertIn("SUBSPACE_LOCKDOWN_ID=fixture-id", (self.home / "targets/example/summary.env").read_text())

    def test_local_demo_runs_the_host_path_and_finishes_from_this_runs_summary(self):
        # install.sh --local-demo against the fake VM, on a fake Mac with a running Lima VM: setup gets the demo's
        # network options as flags, and the desktop profile, its universe included, comes from this run's results.
        host_home, profile = self.work / "host-home", self.work / "profile"
        (host_home / ".lima/demo").mkdir(parents=True)
        (host_home / ".lima/demo/ssh.config").write_text("")
        for name, body in (("limactl", "[ \"$1\" = list ] && echo Running"), ("sw_vers", "echo 14.0"),
                           ("uname", "if [ \"$1\" = -m ]; then echo arm64; else echo Darwin; fi"), ("curl", "exit 0")):
            (self.tools / name).write_text(f"#!/bin/sh\n{body}\nexit 0\n")
            (self.tools / name).chmod(0o755)
        demo = {"address": "100.64.0.1", "controlCA": "fixture control CA\n", "fleetCA": "fixture fleet CA\n",
                "desktop-key": "fixture key\n", "owner-invite": "fixture invite\n"}
        with tarfile.open(self.results, "w:gz") as result:
            for name, text in (("summary.env", "SUBSPACE_LOCKDOWN=0\nSUBSPACE_FLEET_UNIVERSE=movies\n"),
                               ("audit.txt", "fixture audit\n"), ("audit.exit", "0\n"),
                               ("local-demo.json", json.dumps(demo))):
                entry = tarfile.TarInfo(name)
                entry.size = len(text.encode())
                result.addfile(entry, io.BytesIO(text.encode()))
        _, env = self.archive_command()
        env.update(HOME=str(host_home), SUBSPACE_DESKTOP_DIR=str(profile), FIXTURE_SETUP_ARGS=str(self.work / "args"))
        run = subprocess.run(["bash", str(self.root / "install.sh"), "--local-demo", "--target", "demo"],
                             cwd=self.work, env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        state = self.home / "targets/demo"
        args = (self.work / "args").read_text().split()
        self.assertEqual(args[args.index("--demo-network-port"):][:4],
                         ["--demo-network-port", (state / "local-demo-port").read_text().strip(), "--demo-desktop-key",
                          "--demo-owner-invite"])
        self.assertEqual((profile / "fleet-universe").read_text(), "movies\n")
        self.assertEqual((profile / "owner-invite").read_text(), "fixture invite\n")
        self.assertEqual(json.loads((profile / "embedded-network.json").read_text())["api_address"], "100.64.0.1")
        self.assertIn("SUBSPACE_FLEET_UNIVERSE=movies\n", (state / "summary.env").read_text())
        self.assertEqual(list((self.vm / "root").iterdir()), [], "the run's upload is removed")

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
            self.assert_noop_receiver_refused(packaged)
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

    @receiver_tools
    def test_bash_does_not_accept_a_noop_receiver(self):
        self.assert_noop_receiver_refused(self.archive)

    def test_release_and_snapshot_require_a_regular_receiver(self):
        receiver = self.setup.with_name("receive-payload.sh")
        self.init()
        receiver.unlink()
        receiver.symlink_to("setup.sh")
        self.assertIn("snapshot payload receiver is not a regular file", self.archive(fails=True))
        shutil.rmtree(self.root / ".git")
        self.assertIn("release payload receiver is not a regular file", self.archive(fails=True))
        self.assertFalse(self.capture.exists())

    @unittest.skipUnless(shutil.which("pwsh") and shutil.which("iconv"), "requires pwsh and iconv")
    def test_host_lists_have_the_same_on_disk_grammar(self):
        path = self.root / "subspace-installer/host-payload/excludes"
        fixture = self.work / "read-list.ps1"
        fixture.write_text("param($Packager, $Tree)\n$ErrorActionPreference = 'Stop'\n. $Packager\n"
                           "ConvertTo-Json -Compress -InputObject @(Read-PayloadList $Tree 'excludes')\n")
        out = self.work / "output"
        out.mkdir()
        for data, valid in ((b"# ignored\r\n\r\n # literal\r\ncaf\xc3\xa9", True),
                            (b"\xff", False), (b"a\r\r\n", False), (b"#\x00", False),
                            (b"#\xc2\x85", False), (b"a\tb", False), (b"\xef\xbb\xbfthing", False)):
            with self.subTest(data=data):
                path.write_bytes(data)
                shell = subprocess.run(["sh", PACKER, out, self.root], capture_output=True)
                ps = subprocess.run(["pwsh", "-NoProfile", "-File", fixture, PS_PACKER, self.root], capture_output=True)
                self.assertEqual(shell.returncode == 0, valid, shell.stderr)
                self.assertEqual(ps.returncode == 0, valid, ps.stderr)
                if valid:
                    self.assertEqual(json.loads(ps.stdout), listed_paths(path))

    def assert_noop_receiver_refused(self, archive):
        receiver = self.setup.with_name("receive-payload.sh")
        original = receiver.read_bytes()
        try:
            receiver.write_bytes(b"#!/bin/bash\nexit 0\n" + original)
            self.assertRegex(archive(publish=True, fails=True), r"Could not read the setup results|Remote command failed")
        finally:
            receiver.write_bytes(original)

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

    def test_missing_or_partially_read_excludes_send_nothing(self):
        excludes = self.root / "subspace-installer/host-payload/excludes"
        excludes.unlink()
        self.assertIn("Could not read the payload excludes list", self.archive(fails=True))
        self.assertFalse(self.capture.exists())
        excludes.write_text("fail-this-read\n")
        iconv = self.tools / "iconv"
        iconv.write_text(f'''#!/bin/sh
input=$(cat)
case $input in fail-this-read) printf 'node_modules\\n'; exit 1 ;; esac
printf '%s\\n' "$input" | {shlex.quote(shutil.which("iconv"))} "$@"
''')
        iconv.chmod(0o755)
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


class TargetLockTests(unittest.TestCase):
    """One installer run at a time against a target from this workstation: run B cannot finish while run A holds
    the target, in both host installers, and in bash with util-linux flock or, where there is none, Perl's."""

    def wait(self, path, process):
        deadline = time.monotonic() + 20
        while not path.exists():
            if process.poll() is not None:
                self.fail(f"{path.name} never came: {process.communicate()}")
            self.assertLess(time.monotonic(), deadline)
            time.sleep(.05)

    def check(self, run):
        with tempfile.TemporaryDirectory() as folder:
            state = Path(folder)
            first = subprocess.Popen(run(state, "a"), stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            second = None
            try:
                self.wait(state / "a.started", first)
                second = subprocess.Popen(run(state, "b"), stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                time.sleep(1)
                self.assertFalse((state / "b.started").exists(), "B ran while A held the target")
                self.assertIsNone(second.poll())
                (state / "a.release").touch()
                self.assertEqual(first.wait(timeout=20), 0)
                self.wait(state / "b.started", second)
                (state / "b.release").touch()
                output, errors = second.communicate(timeout=20)
                self.assertEqual(second.returncode, 0, errors)
                self.assertIn("Waiting for another installer run against target 'example' to finish.", output)
            finally:
                for path in ("a.release", "b.release"):
                    (state / path).touch()
                for process in (first, second):
                    if process:
                        process.communicate(timeout=20)

    def bash(self, path):
        script = (REPO / "install.sh").read_text()
        functions = re.search(r"(?ms)^lock_target\(\) \{\n.*?^\}\n", script).group(0)
        opener = re.search(r"(?ms)^open_setup_run\(\) \{\n(.*?)    trap cleanup_setup_upload EXIT", script).group(1)
        program = ('state=$1 target=example\nsay() { printf "==> %s\\n" "$*"; }\n'
                   'die() { printf "install: %s\\n" "$*" >&2; exit 1; }\n' + functions + opener +
                   ': > "$state/$2.started"\nwhile [ ! -e "$state/$2.release" ]; do sleep 0.05; done\n')
        bash = shutil.which("bash")
        return lambda state, name: ["env", f"PATH={path}", bash, "-euc", program, "lock-test", str(state), name]

    @unittest.skipUnless(shutil.which("flock"), "needs util-linux flock")
    def test_bash_with_flock(self):
        self.check(self.bash(os.environ["PATH"]))

    @unittest.skipUnless(shutil.which("perl"), "needs Perl")
    def test_bash_with_perl_where_there_is_no_flock(self):
        with tempfile.TemporaryDirectory() as folder:
            tools = Path(folder)
            for tool in ("perl", "sleep"):
                (tools / tool).symlink_to(shutil.which(tool))
            self.check(self.bash(str(tools)))

    @unittest.skipUnless(shutil.which("pwsh"), "needs PowerShell (pwsh)")
    def test_powershell(self):
        function = re.search(r"(?ms)^function Lock-Target \{\n.*?^\}\n", (REPO / "install.ps1").read_text()).group(0)
        program = ("param($State, $Name)\n$Target = 'example'\nfunction Say([string]$Message) { Write-Host \"==> $Message\" }\n"
                   + function + "$lock = Lock-Target\n[IO.File]::WriteAllText((Join-Path $State \"$Name.started\"), '')\n"
                   "while (-not (Test-Path (Join-Path $State \"$Name.release\"))) { Start-Sleep -Milliseconds 50 }\n"
                   "$lock.Dispose()\n")

        def run(state, name):
            script = state / "lock.ps1"
            script.write_text(program)
            return ["pwsh", "-NoProfile", "-File", str(script), str(state), name]
        self.check(run)


if __name__ == "__main__":
    unittest.main()
