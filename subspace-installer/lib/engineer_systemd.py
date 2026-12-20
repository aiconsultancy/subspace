"""The Engineer's command execution and systemd boundary."""

import subprocess

SYSTEMCTL = "/usr/bin/systemctl"
ACTIVE_UNIT_STATES = {"active", "activating", "deactivating", "reloading", "refreshing", "maintenance"}
STOPPED_UNIT_STATES = {"inactive", "failed"}


def command(*args, timeout=8, capture=False, input=None):
    try:
        return subprocess.run(args, timeout=timeout, check=False, input=input, text=True,
                              stdin=subprocess.DEVNULL if input is None else None,
                              stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                              stderr=subprocess.PIPE if capture else subprocess.DEVNULL, errors="replace")
    except (OSError, subprocess.TimeoutExpired):
        return subprocess.CompletedProcess(args, 125, "")


def flags(output):
    return dict(line.split("=", 1) for line in (output or "").splitlines() if "=" in line)


def show(unit, properties, run):
    return run(SYSTEMCTL, "show", "--property=" + properties, "--", unit, capture=True)


def unit_state(unit, run):
    shown = show(unit, "ActiveState,LoadState", run)
    fields = flags(shown.stdout) if shown.returncode == 0 else {}
    # --collect can remove a finished unit before a restarted worker queries it.
    return "inactive" if fields.get("LoadState") == "not-found" else fields.get("ActiveState")


def transient(root, unit, argv, *properties):
    stderr = () if any(prop.startswith("StandardError=") for prop in properties) else ("--property=StandardError=journal",)
    return root("/usr/bin/systemd-run", "--quiet", "--wait", "--collect", "--unit=" + unit,
                "--property=LogNamespace=subspace-fleet", *stderr,
                *(f"--property={prop}" for prop in properties), *argv, timeout=None)
