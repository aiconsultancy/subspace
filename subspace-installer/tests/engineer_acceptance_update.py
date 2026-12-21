"""Disposable-VM-only systemd exercise; never installs or enables a live fleet."""

from contextlib import closing, contextmanager
import hashlib
import grp
import json
import os
from pathlib import Path
import pwd
import shutil
import sqlite3
import stat
import subprocess
from tempfile import NamedTemporaryFile, mkdtemp
from threading import Thread
import time
from unittest.mock import patch
from uuid import uuid4

from engineer_evidence import Failure, defer_interrupts
import engineer_grant
from engineer_install import UPDATE_START_TIMEOUT, pair_mount, provision_check_group, update_unit
from engineer_journal import Journal
from engineer_model import ENGINEER_CHECK_GROUP, mount_unit_name
import engineer_requests as requests
from engineer_scratch import share_check_export
from engineer_update_entry import Submission, planner
from payload import MANIFEST, managed_paths, parse
from payload_manifest import MANIFEST_HEADER

SYSTEMCTL = "/usr/bin/systemctl"
UNITS = Path("/run/systemd/system")
REPO = Path(__file__).resolve().parents[2]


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


def emit_unit(path, text, units):
    """Publish atomically and arm teardown before a handled signal can interrupt the caller."""
    with defer_interrupts(), NamedTemporaryFile("w", dir=path.parent, prefix=".engineer-fixture-",
                                               encoding="utf-8", delete=False) as file:
        temporary = Path(file.name)
        try:
            file.write(text)
            file.close()
            temporary.chmod(0o644)
            if path in units:
                temporary.replace(path)
            else:
                os.link(temporary, path)  # First publication must not replace an existing unit.
                units.append(path)
        finally:
            temporary.unlink(missing_ok=True)


def fixture_sources(repo):
    """Copy only ordinary files explicitly shipped in the installer or named as fixture inputs."""
    installer = Path("subspace-installer")
    table = installer / "lib/payload.list"
    if not stat.S_ISREG((repo / table).lstat().st_mode) or (repo / installer / "lib").is_symlink():
        raise Failure("the fixture payload table must be a regular checkout file")
    entries = parse((repo / table).read_text())
    managed_paths(entries)
    libs = (installer / source for source, target, _, optional in entries if source == target and not optional
            and Path(source).parent == Path("lib")
            and (source.endswith(".py") or source == "lib/engineer-admission.guard")
            and source != "lib/engineer_update_runner.py")
    tests = (installer / "tests" / name for name in ("engineer_acceptance_update_child.py",
             "engineer_update_acceptance_test.py", "engineer_update_fixture.py", "engineer_inventory_fixture.py"))
    return (*libs, *tests, Path("deployment-repo/template/scripts/update-pins.py"))


def verify_checkout_inputs(repo, sources):
    """Git may use checkout-local configuration. Run every read without root privileges."""
    uid = repo.stat().st_uid
    if uid == 0:
        raise Failure("use an unprivileged-owned checkout or a clean source archive")
    prefix = ()
    if os.geteuid() == 0:
        try:
            gid = pwd.getpwuid(uid).pw_gid
        except KeyError:
            raise Failure("the fixture checkout owner has no local account") from None
        if gid == 0:
            raise Failure("the fixture checkout owner must have a non-root primary group")
        prefix = ("/usr/bin/setpriv", f"--reuid={uid}", f"--regid={gid}", "--clear-groups", "--no-new-privs",
                  "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all", "--")
    elif os.geteuid() != uid or os.getuid() != uid:
        raise Failure("the fixture checkout must belong to the unprivileged caller")
    git = (*prefix, "/usr/bin/git", "--no-pager", "--literal-pathspecs", "-c", "core.fsmonitor=false",
           "-c", "core.hooksPath=/dev/null")
    env = {"PATH": "/usr/bin:/bin", "HOME": "/nonexistent", "LC_ALL": "C", "GIT_CONFIG_NOSYSTEM": "1",
           "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_OPTIONAL_LOCKS": "0"}
    paths = ("--", "subspace-installer/lib/payload.list", *sources)
    for operation in (("ls-files", "--error-unmatch"),
                      ("diff", "--quiet", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "HEAD")):
        if subprocess.run((*git, *operation, *paths), cwd=repo, env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30, check=False).returncode:
            raise Failure("the fixture needs clean tracked inputs or a clean source archive")


def fixture_tree(root):
    """Stage from a clean archive or checkout; no ignored, untracked or local configuration trees are copied."""
    repo = root / "fixture"
    installer = repo / "subspace-installer"
    sources = fixture_sources(REPO)
    if os.path.lexists(REPO / ".git"):
        verify_checkout_inputs(REPO, sources)
    for source in sources:
        path = REPO / source
        if not stat.S_ISREG(path.lstat().st_mode) or any((REPO / parent).is_symlink() for parent in source.parents):
            raise Failure("a fixture input is not a regular checkout file")
        target = repo / source
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, target)
    for path in (repo, *repo.rglob("*")):
        if not path.is_symlink():
            path.chmod(0o755 if path.is_dir() else 0o644)
    script = planner(installer)
    child = installer / "tests/engineer_acceptance_update_child.py"
    # This fixture executable stands in for the packaged production runner at the same rendered entry path.
    script.write_text(f"import runpy\nrunpy.run_path({str(child)!r}, run_name='__main__')\n")
    script.chmod(0o644)
    name = script.relative_to(installer).as_posix()
    digest = hashlib.sha256(script.read_bytes()).hexdigest()
    manifest = installer / "lib" / MANIFEST
    manifest.write_text(f"{MANIFEST_HEADER}\n{digest}  {name}\n")
    manifest.chmod(0o644)
    return child, installer


@contextmanager
def fixture_host(run):
    suffix = uuid4().hex[:8]
    root = Path(mkdtemp(prefix="subspace-update-fixture-", dir="/var/lib"))
    root.chmod(0o755)
    accounts, units, created_group = [], [], False
    try:
        with defer_interrupts():
            try:
                grp.getgrnam(ENGINEER_CHECK_GROUP)
            except KeyError:
                checked(run, "fixture check group creation", "/usr/sbin/groupadd", "--system", "--", ENGINEER_CHECK_GROUP)
                created_group = True
        check_gid = provision_check_group()
        for role in ("admin", "requester", "outsider"):
            name = f"ssfix-{role}-{suffix}"
            checked(run, "synthetic account creation", "/usr/sbin/useradd", "--system", "--user-group",
                    "--no-create-home", "--shell", "/usr/sbin/nologin", "--", name)
            accounts.append(name)
        yield root, accounts, units, suffix, check_gid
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
            if created_group:
                checked(run, "fixture check group retirement", "/usr/sbin/groupdel", "--", ENGINEER_CHECK_GROUP)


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
    with fixture_host(run) as (root, accounts, units, suffix, check_gid):
        admin, requester, outsider = accounts
        who = pwd.getpwnam(admin)
        helper, app = fixture_tree(root)
        exercise_request_grant(root, accounts, helper, run)
        scratch = root / "pairs"
        scratch.mkdir()
        mount = UNITS / mount_unit_name(scratch)
        emit_unit(mount, pair_mount((who.pw_uid, check_gid), 1024, os.uname().release, scratch=scratch), units)
        update = UNITS / f"subspace-engineer-fixture-{suffix}.service"
        config = root / "fixture.json"
        state = root / "fixture-state"
        state.mkdir(mode=0o700)
        os.chown(state, who.pw_uid, who.pw_gid)
        settings = {"scratch": str(scratch), "state": str(state), "requestUsers": accounts}
        config.write_text(json.dumps(settings))
        config.chmod(0o644)

        def render(enabled):
            text = update_unit(app, config, enabled=enabled, user=admin, home=root, scratch=scratch,
                               memory_mib=1024, credentials=())
            emit_unit(update, text, units)
            checked(run, "fixture daemon reload", SYSTEMCTL, "daemon-reload")

        def start(timeout=110):
            try:
                return run(SYSTEMCTL, "start", "--wait", "--", update.name, timeout=timeout).returncode
            except (OSError, subprocess.TimeoutExpired) as error:
                raise Failure("the fixture start could not be confirmed") from error

        render(False)
        if start() or (scratch / "result.json").exists() or scratch.is_mount():
            raise Failure("the disabled update fixture started")
        render(True)
        fixture_planner = planner(app)
        code = fixture_planner.read_bytes()
        fixture_planner.write_bytes(code + b"\n# fixture simulates a leftover planner\n")
        if start() or (scratch / "result.json").exists():
            raise Failure("an unverified planner reached the fixture runner")
        fixture_planner.write_bytes(code)
        # Leave a real planner claim running until the shipped unit's own startup deadline stops the process.
        config.write_text(json.dumps({**settings, "hangOnce": True}))
        if start(UPDATE_START_TIMEOUT + 45) == 0:
            raise Failure("the fixture planner ignored the startup timeout")
        timed_out = checked(run, "fixture startup timeout", SYSTEMCTL, "show", "--value", "--property=Result", "--",
                            update.name, capture=True).stdout.strip()
        if timed_out != "timeout":
            raise Failure("systemd did not stop the fixture planner for its startup timeout")
        deadline = time.monotonic() + 30
        while scratch.is_mount() and time.monotonic() < deadline:
            time.sleep(0.25)
        if scratch.is_mount() or any(scratch.iterdir()):
            raise Failure("systemd did not release and empty the timed-out fixture's scratch mount")
        config.write_text(json.dumps(settings))
        # Keep the new mount alive between the two independent writers. No holder exists during the timeout proof.
        holder = f"subspace-engineer-fixture-holder-{suffix}.service"
        try:
            checked(run, "shared fixture scratch lease", "/usr/bin/systemd-run", "--collect", f"--unit={holder}",
                    "--property=Type=oneshot", "--property=RemainAfterExit=yes", f"--property=RequiresMountsFor={scratch}",
                    "--", "/usr/bin/true")
            filesystem = checked(run, "shared fixture scratch type", "/usr/bin/findmnt", "-n", "-o", "FSTYPE",
                                 "--mountpoint", scratch, capture=True).stdout.strip()
            stats = os.statvfs(scratch)
            if (filesystem != "tmpfs" or scratch.stat().st_dev == root.stat().st_dev
                    or not 0 < stats.f_blocks * stats.f_frsize <= 256 << 20 or not 0 < stats.f_files <= 65536):
                raise Failure("the fixture scratch is not on its own quota-bounded tmpfs")
            export = scratch / "deployment-export"
            export.mkdir(mode=0o750)
            proof = export / "fixture.txt"
            proof.write_text("synthetic deployment export\n")
            for path in (export, proof):
                os.chown(path, who.pw_uid, check_gid)
            share_check_export(export, gid=check_gid)
            checked(run, "dynamic check user reads the private export", "/usr/bin/systemd-run", "--wait", "--collect",
                    "--property=DynamicUser=yes", f"--property=SupplementaryGroups={ENGINEER_CHECK_GROUP}",
                    "--property=TemporaryFileSystem=/mnt:ro", f"--property=BindReadOnlyPaths={export}:/mnt/engineer-worktree",
                    "--property=ProtectSystem=strict", "--property=PrivateNetwork=yes", "--property=RuntimeMaxSec=20",
                    f"--property=RequiresMountsFor={scratch}", "--", "/usr/bin/python3", "-I", "-B", helper,
                    "read-export", "/mnt/engineer-worktree", str(who.pw_uid))
            checked(run, "unrelated user cannot list the private export", "/usr/sbin/runuser", "-u", outsider, "--",
                    "/usr/bin/python3", "-I", "-B", helper, "deny-export", export)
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
        finally:
            checked(run, "shared fixture scratch lease retirement", SYSTEMCTL, "stop", "--", holder)
        if result != {"plannerTestsPassed": True, "sharedDevice": True, "freshSurvey": True, "timeoutRecovered": True}:
            raise Failure("the fixture update summary was incomplete")
        return {**result, "gateOff": True, "peerGrant": True, "stalePlannerRejected": True, "exportIsolation": True,
                "syntheticAccounts": len(accounts), "freshSurveyReason": "Checked a fixture inventory only.",
                "requiredCredential": None, "requiredCredentialReason": "The shipped unit loads no required credential."}
