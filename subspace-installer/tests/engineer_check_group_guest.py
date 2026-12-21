"""Run the installed check-group acceptance on a fresh marked disposable systemd VM."""

import argparse
import os
from pathlib import Path
import shutil
import signal
import stat
import subprocess
import sys


def require_archive(root):
    """Only a root-owned, protected extracted source archive may supply privileged fixture code."""
    if root != root.resolve(strict=True) or os.path.lexists(root / ".git"):
        raise ValueError("Use a clean root-owned source archive, not a checkout or symbolic link.")
    for path in (*root.parents, root, root / "subspace-installer"):
        protected(path, directory=True)
    for section in ("lib", "tests"):
        tree = root / "subspace-installer" / section
        protected(tree, directory=True)
        for folder, dirs, names in os.walk(tree, followlinks=False):
            for name in dirs:
                protected(Path(folder) / name, directory=True)
            for name in names:
                protected(Path(folder) / name, directory=False)


def protected(path, *, directory, readable=True):
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    access = (0o005 if directory else 0o004) if readable else 0
    if info.st_uid != 0:
        raise ValueError(f"Archive path is not root-owned: {path}")
    if not kind(info.st_mode) or info.st_mode & 0o022 or info.st_mode & access != access:
        raise ValueError(f"Expected a root-owned protected archive path readable by the fixture user: {path}")


def command(*argv, timeout=30, capture=False, env=None):
    return subprocess.run(argv, timeout=timeout, capture_output=capture, text=True, env=env, check=False)


def exercise(archive, run=command):
    from engineer_acceptance_update import SYSTEMCTL, UNITS, checked, emit_unit, fixture_host, require_disposable
    from engineer_evidence import defer_interrupts
    from engineer_install import pair_mount, update_unit
    from engineer_model import ENGINEER_PAIR_MOUNT, STATE, UPDATE, UPDATE_SCRATCH
    import pwd

    require_disposable(Path("/etc/subspace-disposable"))
    if os.path.lexists(STATE):
        raise ValueError("Use a fresh disposable VM without /var/lib/subspace-fleet.")
    for name in (UPDATE, ENGINEER_PAIR_MOUNT):
        status = checked(run, "fixture unit absence check", SYSTEMCTL, "show", "--property=LoadState", "--value",
                         name, capture=True)
        if status.stdout.strip() != "not-found":
            raise ValueError(f"Refusing to replace existing unit {name}.")

    units, created, test_failure, failure = [], False, None, None
    try:
        with fixture_host(run) as (home, accounts, units, _suffix, group):
            user = accounts[0]
            owner = pwd.getpwnam(user).pw_uid
            if owner == 0:
                raise ValueError("The fixture supervisor must not be root.")
            with defer_interrupts():
                STATE.mkdir(mode=0o755)
                created = True
            STATE.chmod(0o755)
            UPDATE_SCRATCH.mkdir(mode=0o755, parents=True)
            UPDATE_SCRATCH.parent.chmod(0o755)
            mount = UNITS / ENGINEER_PAIR_MOUNT
            emit_unit(mount, pair_mount((owner, group), 1024, os.uname().release, scratch=UPDATE_SCRATCH).replace(
                "StopWhenUnneeded=yes", "StopWhenUnneeded=no"), units)
            installer = archive / "subspace-installer"
            definition = update_unit(installer, home / "unused.json", enabled=True, user=user, home=home,
                                     scratch=UPDATE_SCRATCH, memory_mib=1024, credentials=())
            # Keep the enabled-form identity/cgroup properties, but stage a unit that can never run the planner.
            unit = definition.replace("[Unit]\n", "[Unit]\nRefuseManualStart=yes\n", 1)
            unit = "\n".join("ExecStart=/usr/bin/false" if line.startswith("ExecStart=") else line
                             for line in unit.split("\n") if not line.startswith(("ExecCondition=", "ExecStopPost=")))
            emit_unit(UNITS / UPDATE, unit, units)
            checked(run, "fixture manager reload", SYSTEMCTL, "daemon-reload")
            checked(run, "fixture scratch mount", SYSTEMCTL, "start", "--", mount.name)
            try:
                result = run("/usr/bin/python3", "-I", "-B", str(installer / "tests/engineer_checks_test.py"),
                             "GuestExportTests.test_installed_check_group_dynamic_user_reads_engineer_export", timeout=120,
                             env={"PATH": "/usr/bin:/bin", "ENGINEER_TEST_CHECK_GROUP": "1", "LC_ALL": "C.UTF-8"})
                if result.returncode:
                    raise ValueError(f"The guest check-group acceptance failed (exit {result.returncode}).")
            except (Exception, KeyboardInterrupt) as error:
                test_failure = error
                raise
    except (Exception, KeyboardInterrupt) as error:
        if test_failure is not None and error is not test_failure:
            failure = ValueError(f"{test_failure} Fixture teardown also failed: {error}")
        else:
            failure = error
    finally:
        if created:
            try:
                with defer_interrupts():
                    if UPDATE_SCRATCH.is_mount() or any(path.exists() for path in units):
                        raise ValueError("Fixture cleanup could not be confirmed; the staged state was preserved.")
                    shutil.rmtree(STATE)
            except (Exception, KeyboardInterrupt) as error:
                if failure is not None:
                    raise ValueError(f"{failure} State cleanup also failed: {error}") from error
                raise
    if failure is not None:
        raise failure


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--yes", action="store_true", required=True, help="allow setup on a fresh disposable guest")
    parser.parse_args(argv)
    def interrupt(*_):
        raise KeyboardInterrupt
    for signum in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(signum, interrupt)
    try:
        archive = Path(__file__).absolute().parents[2]
        protected(Path("/etc/subspace-disposable"), directory=False, readable=False)
        if os.geteuid() != 0:
            raise ValueError("Run the fixture as root on the marked guest.")
        require_archive(archive)
        sys.path[:0] = [str(archive / "subspace-installer" / name) for name in ("lib", "tests")]
        from engineer_acceptance import acceptance_lock

        with acceptance_lock(Path("/run/subspace-engineer-acceptance.lock")):
            exercise(archive)
    except (Exception, KeyboardInterrupt) as error:  # Entry point reports incomplete fixture cleanup too.
        sys.exit(f"engineer-check-group: {error}")


if __name__ == "__main__":
    main()
