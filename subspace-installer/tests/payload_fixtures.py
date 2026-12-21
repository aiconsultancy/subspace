"""Synthetic host checkout, SSH transport and receiver fixtures for installer tests."""

from inspect import getsource
import io
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

from install_ps1_fixture import posix_install_ps1


REPO = Path(__file__).resolve().parents[2]
PATHS = ("subspace-installer", "subspace-api", "subspace-web", "subspace-irc", "scripts/local-stack", "agent-skills")
ORIGIN = "https://fixture-user:fixture-pass@git.example.com/team/subspace.git?token=fixture#fragment"
SANITISED = "https://git.example.com/team/subspace.git"
LOCKDOWN_ID = "0123456789abcdef"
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
LIST_ENTRIES = [" # literal", "café", "\U0010ffff"]
VALID_LIST = b"# ignored\r\n\r\n # literal\r\ncaf\xc3\xa9\r\n\xf4\x8f\xbf\xbf"
INVALID_LISTS = {
    b"#\x00": "control",
    b"#\x00\n": "control",
    b"a\x00b\n": "control",
    b"a\r\r\n": "control",
    b"a\tb": "control",
    b"#\x7f": "control",
    b"#\xc2\x85": "control",
    b"\xef\xbb\xbfthing": "bom",
    b"#\xff": "encoding",
    b"#\xc0\x80": "encoding",  # Overlong encoding.
    b"#\xe2\x82": "encoding",  # Incomplete sequence.
    b"#\xed\xa0\x80": "encoding",  # Surrogate.
    b"#\xf4\x90\x80\x80": "encoding",  # Above U+10FFFF.
    b"#\xf8\x88\x80\x80\x80": "encoding",  # Obsolete five-byte sequence.
}
SHELL_LIST_ERRORS = {"control": b"Invalid control character in the list.",
                     "bom": b"Invalid byte-order mark in the list.", "encoding": b"Invalid UTF-8 in the list."}
EXECUTABLES = LISTS / "executables"
sys.path.insert(0, str(REPO / "subspace-installer/lib"))
from payload import list_lines, parse as parse_manifest


def patched(text, replacements):
    for old, new in replacements.items():
        assert old in text, f"Fixture pattern did not match: {old!r}"
        text = text.replace(old, new)
    return text


def listed_paths(path):
    return [line for _, line in list_lines(path.read_bytes().decode("utf-8"))]


def payload_text(base):
    return (base / "lib/payload.list").read_bytes().decode("utf-8")


def run_by_path():
    """What the VM runs by path from the tree, so needs its execute bit (host-payload/run-by-path)."""
    return set(listed_paths(LISTS / "run-by-path"))


def contract_paths():
    """What the receiver requires of a payload: the manifest's required rows and the paths the required and
    run-by-path lists name, never the Windows mode list (host-payload/executables)."""
    listing = payload_text(REPO / "subspace-installer")
    required = {f"subspace-installer/{source}" for source, _, _, optional in parse_manifest(listing) if not optional}
    return required.union(listed_paths(LISTS / "required"), run_by_path())


def seed_contract(root):
    """Use the real payload manifest, with harmless stand-ins for the files this fixture doesn't run, and the files
    the Windows mode list names, which PowerShell's packer marks executable."""
    listing = payload_text(REPO / "subspace-installer")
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
        self.confirmation = "off"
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
from pathlib import Path
import re
import shlex
import shutil
import signal
import subprocess
import sys
import time

def fixture_exit(code):
    code = int(code)
    if code == 137:
        os.kill(os.getpid(), signal.SIGKILL)
    sys.exit(code)

host = next(index for index, arg in enumerate(sys.argv) if arg == 'subspace-target' or arg.startswith('lima-'))
command = ' '.join(sys.argv[host + 1:])
remote = shlex.split(command)
if log := os.environ.get('FIXTURE_SSH_LOG'):
    with open(log, 'a') as record:
        record.write(command + '\n')
if remote[:5] == ['sudo', '-n', 'timeout', '-k', '2']:
    assert remote[5] in {'5', '15'} and 'ServerAliveInterval=5' in sys.argv and 'ServerAliveCountMax=2' in sys.argv
    remote = remote[:2] + remote[6:]
# A control master may outlive the installer: no ssh may hold a target's lock.
held = [os.readlink(f'/proc/self/fd/{fd}') for fd in os.listdir('/proc/self/fd') if fd.isdecimal()
        and os.path.exists(f'/proc/self/fd/{fd}')]
assert not any('/locks/' in path and path.endswith('.lock') for path in held), f'ssh was given a target lock: {held}'
if '-O' in sys.argv or remote == ['true']:
    pass  # A control command for the shared connection, or a reachability check.
elif remote[:5] == ['sudo', '-n', 'subspace-setup', 'lockdown', 'confirm-id']:
    assert remote[5:] == [os.environ['FIXTURE_LOCKDOWN_RECEIPT']], remote
    assert 'ControlMaster=no' in sys.argv and 'ControlPath=none' in sys.argv, sys.argv
    if 'FIXTURE_CONFIRM_EXIT' in os.environ:
        sys.exit(int(os.environ['FIXTURE_CONFIRM_EXIT']))
    (Path(os.environ['FIXTURE_VM']) / 'lockdown-confirmed').write_text(remote[5])
elif remote == ['sudo', '-n', 'subspace-setup', 'irc-server', 'add', '-']:
    assert json.load(sys.stdin)['fleet'] == 'fleet'
elif remote == ['sudo', '-n', 'subspace-setup', 'irc-server', 'secret', 'admiral']:
    print('fixture password')
elif remote == ['sudo', '-n', 'subspace-setup', 'irc-server', 'hq', 'admiral']:
    print('#org-hq')
elif remote[:3] == ['sudo', '-n', 'mktemp']:
    if 'FIXTURE_UPLOAD_REPLY' in os.environ:
        print(os.environ['FIXTURE_UPLOAD_REPLY'])
        sys.exit(int(os.environ.get('FIXTURE_UPLOAD_EXIT', '0')))
    vm = Path(os.environ['FIXTURE_VM'])
    (vm / 'root').mkdir(exist_ok=True)
    run = Path(subprocess.check_output(['mktemp', '-d', vm / 'root/subspace-setup-run.XXXXXXXX'], text=True).strip())
    print('/' + str(run.relative_to(vm)))
elif remote[:4] == ['sudo', '-n', 'rm', '-rf']:
    for path in remote[remote.index('--') + 1:] if '--' in remote else remote[4:]:
        shutil.rmtree(os.environ['FIXTURE_VM'] + path)
elif remote[:4] == ['sudo', '-n', 'sh', '-c'] and (spool := re.fullmatch(r'umask 077(?:;| &&) cat > (/root/[^ ]+)', remote[4])):
    target = Path(os.environ['FIXTURE_VM'] + spool[1])
    data = sys.stdin.buffer.read()
    if target.name == 'payload.tgz':
        if os.environ.get('FIXTURE_SPOOL_FAIL'):
            sys.exit(1)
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
    receiver, upload, mode, separator, *args = remote[3:]
    assert receiver == upload + '/receiver.sh' and mode in ('install', 'dry-run') and separator == '--'
    if record := os.environ.get('FIXTURE_SETUP_ARGS'):
        Path(record).write_text(' '.join(args))
    vm = os.environ['FIXTURE_VM']
    if os.environ.get('FIXTURE_PUBLISH') != 'yes':
        shutil.copyfile(os.environ['FIXTURE_RESULTS'], vm + upload + '/result.tgz')
        if 'FIXTURE_NO_RECEIPT' not in os.environ:
            # An applied ID comes with its rollback deadline, as setup records it (vm/host_upload.py RECEIPT).
            receipt = os.environ['FIXTURE_LOCKDOWN_RECEIPT']
            receipt = os.environ.get('FIXTURE_RECEIPT_TEXT', receipt + ' 4102444800' if re.fullmatch('[0-9a-f]{16}', receipt) else receipt)
            Path(vm + upload + '/lockdown-confirmation').write_text(receipt + '\n')
        if 'FIXTURE_WATCHDOG_STOPPED' in os.environ:
            Path(vm + upload + '/setup-stopped').touch()
        if 'FIXTURE_DEMO_NETWORK_STARTED' in os.environ:
            Path(vm + upload + '/demo-network-started').touch()
        if 'FIXTURE_SETUP_LOST' in os.environ:
            sys.exit(255)  # The setup connection is lost; the receipt is read over a new one.
        fixture_exit(os.environ.get('FIXTURE_SETUP_EXIT', '0'))
    # Redirect the receiver's fixed system paths into the fake VM, then run the uploaded copy.
    code = patched(Path(vm + receiver).read_bytes(),
                   {path: vm.encode() + path for path in (b'/run/subspace-setup.lock', b'/usr/local/sbin/subspace-setup',
                                                          b'/opt/subspace/bootstrap')})
    Path(vm + receiver).write_bytes(code)
    result = subprocess.run(['bash', vm + receiver, vm + upload, mode, separator, *args],
                            env={**os.environ, 'PATH': os.environ['FIXTURE_VM_PATH']})
    sys.exit(result.returncode)
elif remote[:4] == ['sudo', '-n', 'sh', '-c'] and 'cat ' in remote[4] and '/lockdown-confirmation' in remote[4]:
    if 'FIXTURE_RECEIPT_LOST' in os.environ:
        fixture_exit(os.environ['FIXTURE_RECEIPT_LOST'])
    vm = os.environ['FIXTURE_VM']
    path = Path(vm + re.search(r'cat (\S+/lockdown-confirmation)', remote[4])[1])
    marker = path.with_name('setup-stopped')

    def race():
        # The receipt's writer finishes between the host's two reads (FIXTURE_RECEIPT_RACE).
        if text := os.environ.get('FIXTURE_RECEIPT_RACE'):
            path.write_text(text + '\n')

    # Follow the host's own order of the two reads.
    if '/demo-network-started' in remote[4]:
        if os.environ.get('FIXTURE_DEMO_RECEIPT_STALL'):
            sys.stdout.buffer.write(b'none\n')
            sys.stdout.buffer.flush()
            time.sleep(48)
        if path.with_name('demo-network-started').exists():
            sys.stdout.buffer.write(b'demo-network-started\n')
    if '/setup-stopped' in remote[4].split('cat ', 1)[0]:
        if marker.exists():
            sys.stdout.buffer.write(b'watchdog-stopped\n')
        race()
        sys.stdout.buffer.write(path.read_bytes())
    else:
        sys.stdout.buffer.write(path.read_bytes())
        race()
        if marker.exists():
            sys.stdout.buffer.write(b'watchdog-stopped\n')
elif remote[:5] == ['sudo', '-n', 'test', '!', '-e'] and remote[-1].endswith('/demo-network-started'):
    if os.environ.get('FIXTURE_DEMO_RECEIPT_STALL'):
        time.sleep(48)
    sys.exit(Path(os.environ['FIXTURE_VM'] + remote[-1]).exists())
elif remote[:3] in (['sudo', '-n', 'cat'], ['sudo', '-n', 'base64']) and remote[-1].endswith(('/result.tgz', '/lockdown-confirmation')):
    if remote[-1].endswith('/result.tgz') and (case := os.environ.get('FIXTURE_RESULT_STREAM')):
        Path(os.environ['FIXTURE_RESULT_PID']).write_text(str(os.getpid()))
        if case == 'stall':
            sys.stdout.buffer.write(b'AAAA')
            sys.stdout.buffer.flush()
            time.sleep(48)
        else:
            chunk = b'A' * (1024 * 1024)
            for _ in range(44):
                sys.stdout.buffer.write(chunk)
        sys.exit()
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
        self.setup.write_text(f'#!/bin/sh\nprintf "off\\n" > "$SUBSPACE_SETUP_UPLOAD/lockdown-confirmation"\n'
                              f'cp {shlex.quote(str(self.results))} "$SUBSPACE_SETUP_UPLOAD/result.tgz"\n')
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
               "FIXTURE_LOCKDOWN_RECEIPT": self.confirmation,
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
        return ["bash", str(upload / "receiver.sh"), str(upload), mode, "--", *args]

    def vm_mv(self, body):
        """Run body, which sees mv's arguments (-T -- SOURCE DEST), before each of the receiver's renames."""
        wrapper = self.work / "vm-bin/mv"
        wrapper.write_text(f"#!/bin/bash\n{body}\nexec {shlex.quote(REAL_MV)} \"$@\"\n")
        wrapper.chmod(0o755)

    def receive(self, name, archive, mode="install", dest=None):
        return subprocess.run(self.receiver_command(name, archive, mode, dest), capture_output=True, timeout=5,
                              env={**os.environ, "PATH": self.vm_path})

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
        self.confirmation = next((line.split("=", 1)[1] for line in files.get("summary.env", "").splitlines()
                                  if line.startswith("SUBSPACE_LOCKDOWN_ID=") and line.split("=", 1)[1]), "off")
        with tarfile.open(self.results, "w:gz") as result:
            for name, text in files.items():
                entry = tarfile.TarInfo(name)
                entry.size = len(text.encode())
                result.addfile(entry, io.BytesIO(text.encode()))
