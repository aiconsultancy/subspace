"""Disposable-VM-only systemd exercise; never installs or enables a live fleet."""

from contextlib import closing, contextmanager
import hashlib
import grp
import json
import os
from pathlib import Path
import pwd
import secrets
import shutil
import sqlite3
import stat
import subprocess
from tempfile import mkdtemp
from threading import Thread
from unittest.mock import patch
from uuid import uuid4

from engineer_evidence import Failure, defer_interrupts
import engineer_grant
from engineer_install import pair_mount
from engineer_journal import Journal
from engineer_model import UPDATE_SCRATCH
import engineer_requests as requests
from engineer_update_entry import DECISIONS_CREDENTIAL, FORGE_CREDENTIAL, Submission

SYSTEMCTL = "/usr/bin/systemctl"
UNITS = Path("/run/systemd/system")
REPO = Path(__file__).resolve().parents[2]
CREDENTIALS = (FORGE_CREDENTIAL, DECISIONS_CREDENTIAL)


def require_disposable(marker):
    try:
        info = marker.lstat()
    except OSError:
        raise Failure("the root-owned disposable VM marker is missing") from None
    if os.geteuid() != 0 or not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise Failure("a protected root-owned disposable VM marker is required")


def checked(run, label, *argv, timeout=30, capture=False):
    result = run(*map(str, argv), timeout=timeout, capture=capture)
    if result.returncode:
        raise Failure(f"{label} failed (exit {result.returncode})")
    return result


def emit_unit(path, text):
    with path.open("x", encoding="utf-8") as file:
        file.write(text)


def fixture_tree(root):
    """Copy reviewed fixture code and libraries, no working configuration or installed credentials."""
    repo = root / "fixture"
    installer = repo / "subspace-installer"
    tests = installer / "tests"
    tests.mkdir(parents=True)
    shutil.copytree(REPO / "subspace-installer/lib", installer / "lib", ignore=shutil.ignore_patterns("__pycache__"))
    for file in ("engineer_acceptance_update_child.py", "engineer_update_acceptance_test.py",
                 "engineer_update_fixture.py", "engineer_inventory_fixture.py"):
        shutil.copyfile(REPO / "subspace-installer/tests" / file, tests / file)
    scripts = repo / "deployment-repo/template/scripts"
    scripts.mkdir(parents=True)
    shutil.copyfile(REPO / "deployment-repo/template/scripts/update-pins.py", scripts / "update-pins.py")
    for path in (repo, *repo.rglob("*")):
        if not path.is_symlink():
            path.chmod(0o755 if path.is_dir() else 0o644)
    lib = installer / "lib"
    name = "lib/engineer_updates.py"
    digest = hashlib.sha256((installer / name).read_bytes()).hexdigest()
    manifest = lib / "installer-payload.sha256"
    manifest.write_text(f"# installer-payload v1\n{digest}  {name}\n")
    manifest.chmod(0o644)
    return tests / "engineer_acceptance_update_child.py", lib / "engineer_update_entry.py"


@contextmanager
def fixture_host(run):
    suffix = uuid4().hex[:8]
    root = Path(mkdtemp(prefix="subspace-update-fixture-", dir="/var/lib"))
    root.chmod(0o755)
    accounts, units = [], []
    try:
        for role in ("admin", "requester", "outsider"):
            name = f"ssfix-{role}-{suffix}"
            checked(run, "synthetic account creation", "/usr/sbin/useradd", "--system", "--user-group",
                    "--no-create-home", "--shell", "/usr/sbin/nologin", "--", name)
            accounts.append(name)
        yield root, accounts, units, suffix
    finally:
        with defer_interrupts():
            # Stop the recipe before the mount. If either stop is unconfirmed, preserve the paths and accounts.
            for path in reversed(units):
                checked(run, "fixture unit retirement", SYSTEMCTL, "stop", "--", path.name, timeout=45)
            for path in units:
                path.unlink()
            if units:
                checked(run, "fixture daemon reload", SYSTEMCTL, "daemon-reload")
            if (root / "pairs").is_mount():
                raise Failure("the fixture mount remains active; workspace preserved")
            shutil.rmtree(root)
            for name in reversed(accounts):
                checked(run, "synthetic account retirement", "/usr/sbin/userdel", "--", name)
                try:
                    grp.getgrnam(name)
                except KeyError:
                    continue
                checked(run, "synthetic group retirement", "/usr/sbin/groupdel", "--", name)


def exercise_request_grant(root, accounts, helper, run):
    """Use actual kernel peer UIDs and a private grant; the server cannot schedule any host unit."""
    admin, requester, outsider = accounts
    grant = root / "fixture-grant.json"
    grant.write_text(engineer_grant.encode({pwd.getpwnam(user).pw_uid: user for user in (admin, requester)}))
    grant.chmod(0o640)
    lock = engineer_grant.lock_path(grant)
    lock.touch(mode=0o640)
    lock.chmod(0o640)
    socket = root / "fixture.sock"

    def serve(server):
        conn, _ = server.accept()
        with conn, closing(sqlite3.connect(":memory:")) as db:
            requests.handle(conn, Journal(db), grant)

    with (patch.object(engineer_grant, "engineer_gid", return_value=os.getgid()),
          patch.object(requests.updates, "request_update", return_value=Submission.QUEUED)):
        for user, expected in ((requester, "update-queued"), (admin, "update-queued"), (outsider, "not-authorised")):
            with requests.listener(socket) as server:
                # The root harness sends only fixture commands. The updated intake checks the real peer UID.
                server.settimeout(15)
                thread = Thread(target=serve, args=(server,), daemon=True)
                thread.start()
                reply = checked(run, "fixture peer request", "/usr/sbin/runuser", "-u", user, "--", "/usr/bin/python3",
                                "-I", "-B", helper, "request", socket, timeout=15, capture=True)
                thread.join(15)
                if thread.is_alive() or reply.stdout.strip() != expected:
                    raise Failure("the fixture peer authorisation result was unexpected")


def exercise(marker, run):
    require_disposable(marker)  # Before creating anything, including workspaces or transient units.
    with fixture_host(run) as (root, accounts, units, suffix):
        admin, requester, outsider = accounts
        who = pwd.getpwnam(admin)
        helper, entry = fixture_tree(root)
        exercise_request_grant(root, accounts, helper, run)
        scratch = root / "pairs"
        scratch.mkdir()
        mount_name = checked(run, "scratch unit name", "/usr/bin/systemd-escape", "--path", "--suffix=mount",
                             scratch, capture=True).stdout.strip()
        mount = UNITS / mount_name
        emit_unit(mount, pair_mount((who.pw_uid, who.pw_gid), 1024, os.uname().release)
                  .replace(f"Where={UPDATE_SCRATCH}", f"Where={scratch}"))
        units.append(mount)
        update = UNITS / f"subspace-engineer-fixture-{suffix}.service"
        credentials = root / "credentials"
        credentials.mkdir(mode=0o700)

        def render(enabled, *, mode="check", deadline=90):
            lines = ["[Unit]", "Description=Disposable Engineer update fixture"]
            if enabled:
                lines.append(f"RequiresMountsFor={scratch}")
            lines += ["[Service]", "Type=oneshot", f"User={admin}", "MemoryMax=1G", "MemorySwapMax=0",
                      "TasksMax=64", f"TimeoutStartSec={deadline}", "TimeoutStopSec=5", "PrivateNetwork=yes", "NoNewPrivileges=yes",
                      "ProtectSystem=strict", "ProtectHome=yes", f"ReadWritePaths={scratch}",
                      f"Environment=TMPDIR={scratch}", "StandardOutput=null", "StandardError=null",
                      f"ExecCondition=/usr/bin/python3 -I -B {helper} gate {entry.parent.parent}"]
            for name in CREDENTIALS:
                lines += [f"LoadCredential={name}:{credentials / name}", f"ExecStartPre=/usr/bin/test -s %d/{name}"]
            lines.append(f"ExecStart=/usr/bin/python3 -I -B {helper} {mode} {scratch} {admin} {requester} {outsider}")
            if update.exists():
                update.unlink()
            emit_unit(update, "\n".join(lines) + "\n")
            if update not in units:
                units.append(update)
            checked(run, "fixture daemon reload", SYSTEMCTL, "daemon-reload")

        def start():
            try:
                return run(SYSTEMCTL, "start", "--wait", "--", update.name, timeout=110).returncode
            except (OSError, subprocess.TimeoutExpired) as error:
                raise Failure("the fixture start could not be confirmed") from error

        for name in CREDENTIALS:
            file = credentials / name
            file.write_text(secrets.token_hex(16))
            file.chmod(0o600)
        render(False)
        if start() or (scratch / "result.json").exists() or scratch.is_mount():
            raise Failure("the disabled update fixture started")
        original = entry.read_text()
        enabled = original.replace("UPDATE_ENABLED = False", "UPDATE_ENABLED = True", 1)
        if enabled == original:
            raise Failure("could not create the enabled fixture build")
        entry.write_text(enabled)
        render(True)
        secret = credentials / CREDENTIALS[0]
        saved = secret.read_text()
        secret.unlink()
        if start() == 0 or (scratch / "result.json").exists():
            raise Failure("the fixture accepted a missing credential")
        secret.touch(mode=0o600)
        if start() == 0 or (scratch / "result.json").exists():
            raise Failure("the fixture accepted an empty credential")
        secret.write_text(saved)
        secret.chmod(0o600)
        planner = entry.parent / "engineer_updates.py"
        code = planner.read_bytes()
        planner.write_bytes(code + b"\n# fixture simulates a leftover planner\n")
        if start() or (scratch / "result.json").exists():
            raise Failure("an unverified planner reached the fixture runner")
        planner.write_bytes(code)
        render(True, mode="hang", deadline=2)
        if start() == 0:
            raise Failure("the fixture update ignored its startup deadline")
        state = checked(run, "timed-out fixture state", SYSTEMCTL, "show", "--value", "--property=Result", "--",
                        update.name, capture=True).stdout.strip()
        if state != "timeout":
            raise Failure("the fixture runner did not report a startup timeout")
        render(True)
        checked(run, "shared fixture scratch", SYSTEMCTL, "start", "--", mount.name)
        filesystem = checked(run, "shared fixture scratch type", "/usr/bin/findmnt", "-n", "-o", "FSTYPE", "--mountpoint",
                             scratch, capture=True).stdout.strip()
        stats = os.statvfs(scratch)
        if (filesystem != "tmpfs" or scratch.stat().st_dev == root.stat().st_dev
                or not 0 < stats.f_blocks * stats.f_frsize <= 256 << 20):
            raise Failure("the fixture scratch is not on its own size-capped tmpfs")
        device = scratch / "host-device"
        device.write_text(str(scratch.stat().st_dev))
        device.chmod(0o644)
        checked(run, "scratch probe in a second transient unit", "/usr/bin/systemd-run", "--wait", "--collect",
                f"--property=User={admin}", "--property=PrivateNetwork=yes", "--property=NoNewPrivileges=yes",
                f"--property=RequiresMountsFor={scratch}", "--property=RuntimeMaxSec=20", "--property=StandardOutput=null",
                "--property=StandardError=null", "--", "/usr/bin/python3", "-I", "-B", helper, "phase", scratch)
        if start():
            raise Failure("the enabled fixture update unit failed")
        result = json.loads((scratch / "result.json").read_text())
        if result != {"plannerTestsPassed": True, "sharedDevice": True, "freshSurvey": True}:
            raise Failure("the fixture update summary was incomplete")
        return {**result, "gateOff": True, "requiredCredential": True, "peerGrant": True, "stalePlannerRejected": True,
                "timeoutRecovered": True, "syntheticAccounts": len(accounts)}
