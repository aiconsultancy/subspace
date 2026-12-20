"""Build the Engineer's settings and manage its sudoers rule; runtime.py provisions the account and units."""

import json
import os
from pathlib import Path
import pwd
import re
import secrets
import stat
import subprocess
import sys

from engineer_model import DAILY_CHECK, DAILY_TIMER, ENGINEER_SERVICE, STATE, SUDO
from fleet_validate import COMMIT_SHA, GIT_URL, Invalid, require, secret_text
from installer_io import account_matches, installed_exactly

# One root-equivalent repair account per VM, with its own sudoers drop-in and nothing else.
USER = "ss-fleet-engineer"
IRC_PASSWORD = ("fleet-engineer", "irc-password")
# The model the Engineer will use unless engineer.model names another.
DEFAULT_MODEL = "claude-proxy/claude-opus-5-5"
SUDO_RULE = f"{USER} ALL=(ALL:ALL) NOPASSWD: ALL\n"
SUDOERS = Path("/etc/sudoers")
SUDOERS_D = Path("/etc/sudoers.d")
ROOT_UID = ROOT_GID = 0
VISUDO = "/usr/sbin/visudo"
RUNUSER = "/usr/sbin/runuser"
# The harmless command that shows the Engineer can use sudo without a password.
PROBE = "/bin/true"
# Where guided setup (vm/fleet_setup.py) keeps the fleet's answers.
SETUP_INPUTS = Path("/root/fleet")


def credentials(cfg, supplied, previous, prune):
    """The Engineer's IRC credential, using the supplied bytes when present. Without them, a local
    server's generated password is kept, or made; a remote server takes only a supplied one. A prune keeps only a
    generated password. runtime.py checks the password against the server's rules."""
    if not cfg["engineer"]:
        return {} if prune else dict(previous)
    key = IRC_PASSWORD[-1]
    engineer = {} if prune and not previous.get("generated") else dict(previous)
    local = cfg["irc"]["mode"] == "local"
    if supplied is not None:
        engineer = {key: secret_text(supplied, "/".join(IRC_PASSWORD)), "generated": False}
    elif engineer.get("generated") and not local:
        engineer = {}
    if local and key not in engineer:
        engineer = {key: secrets.token_urlsafe(32), "generated": True}
    require(key in engineer, f"Supply {key} in the {IRC_PASSWORD[0]} secrets directory.")
    return engineer


def rule():
    """The rule's path, refused if a directory holds it."""
    path = SUDOERS_D / USER
    require(path.is_symlink() or not path.is_dir(), f"{path} is a directory, not the Chief Engineer's rule.")
    return path


def includes_drop_ins(sudoers):
    """Whether sudoers text includes the configured drop-in directory."""
    return re.search(rf"(?m)^[@#]includedir[ \t]+{re.escape(str(SUDOERS_D))}/?[ \t]*$", sudoers) is not None


def check_drop_ins():
    message = f"The Chief Engineer needs the directory {SUDOERS_D}."
    try:
        info = SUDOERS_D.lstat()
    except FileNotFoundError:
        raise Invalid(message) from None
    require(stat.S_ISDIR(info.st_mode), message)
    require(info.st_uid == ROOT_UID and not info.st_mode & 0o022,
            f"The Chief Engineer needs {SUDOERS_D} to be root-owned and not group- or world-writable.")


def check_sudoers():
    check_drop_ins()
    sudoers = SUDOERS.read_text() if SUDOERS.is_file() else ""
    require(includes_drop_ins(sudoers),
            f"The Chief Engineer needs {SUDOERS} to include {SUDOERS_D} (@includedir {SUDOERS_D}).")
    rule()


class Deferred(Invalid):
    """A plan cannot read an input that the real run must check."""


def check_identity(state):
    """Return False for an absent account; refuse a foreign account or an unreadable registration."""
    try:
        current = pwd.getpwnam(USER)
    except KeyError:
        return False
    try:
        ours = account_matches(state, USER, state / "engineer", current)
    except (OSError, UnicodeError):
        raise Deferred(f"Cannot read the registration of Linux user {USER}.") from None
    require(ours, f"Linux user {USER} is outside this fleet. Resolve the account collision.")
    return True


def preflight():
    """Check existing sudoers; render checks a file newly installed by sudo."""
    if not SUDOERS.exists():
        return
    if not os.access(SUDOERS, os.R_OK) or SUDOERS_D.exists() and not os.access(SUDOERS_D, os.R_OK | os.X_OK):
        raise Deferred(f"Cannot read {SUDOERS} or {SUDOERS_D} to check the Chief Engineer's rule.")
    check_sudoers()


def check_sudo():
    for program in (VISUDO, SUDO[0]):
        require(os.access(program, os.X_OK), f"The Chief Engineer needs sudo: {program} is not executable.")
    check_sudoers()


def revoke_sudo():
    """Remove the rule. sudo reads it at each use, so nothing needs a restart."""
    path = rule()
    try:
        path.unlink()
    except FileNotFoundError:
        return
    descriptor = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def keep_sudo():
    """Only a controlled, byte-exact drop-in survives another mutating operation."""
    path = rule()
    if not (path.exists() or path.is_symlink()):
        return
    exact = False
    try:
        check_drop_ins()
        exact = installed_exactly(path, SUDO_RULE, 0o440, ROOT_UID, ROOT_GID)
    finally:
        if not exact:
            revoke_sudo()


def grant_sudo(write):
    """Install the rule through runtime.py's write(), checked by visudo under its dotted temporary name, which
    sudo's includedir skips."""
    def visudo(path):
        checked = subprocess.run([VISUDO, "-c", "-q", "-f", str(path)], check=False,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        require(checked.returncode == 0, "visudo refused the Chief Engineer's sudoers rule.")

    check_drop_ins()
    path = rule()
    if not installed_exactly(path, SUDO_RULE, 0o440, ROOT_UID, ROOT_GID):
        write(path, SUDO_RULE, 0o440, pending=False, durable=True, check=visudo)


def inspect_sudo():
    """Read-only inspection of the drop-in, independent of sudo's effective policy."""
    check_sudoers()
    path = rule()
    require(path.exists() or path.is_symlink(), f"The Chief Engineer sudo rule is missing: {path}.")
    require(installed_exactly(path, SUDO_RULE, 0o440, ROOT_UID, ROOT_GID),
            f"{path} differs from the installer's rule. Re-run the installer to restore it.")
    return f"{path} is the installer's rule, in a directory {SUDOERS} includes."


def verify_sudo():
    """After the rule is published: sudo's whole policy still parses, and the Engineer runs one harmless command
    through sudo without a password. That proves one command runs noninteractively, not that this drop-in gives
    unrestricted access: a later rule could still narrow it. A failure keeps the rule, which an earlier step chose
    to publish."""
    def ran(*args):
        try:
            return subprocess.run(args, check=False, timeout=30, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                  stderr=subprocess.DEVNULL).returncode == 0
        except (OSError, subprocess.TimeoutExpired):
            return False

    require(ran(VISUDO, "-c", "-q", "-f", str(SUDOERS)),
            f"visudo -c refused the sudo policy in {SUDOERS} with the Chief Engineer's rule in place, which stays. "
            "Fix the policy, then re-run the installer.")
    require(ran(RUNUSER, "-u", USER, "--", *SUDO, PROBE),
            f"{USER} cannot run sudo -n {PROBE}: a later sudoers rule may require a password. Its rule stays. Fix the "
            "policy, then re-run the installer.")


def unit_files(home, config, app):
    """{unit: text} for the Engineer's service and daily check. The service depends on no other fleet unit and has
    no sandbox that would stop sudo, so it runs whatever else has failed."""
    common = [f"User={USER}", f"WorkingDirectory={home}", "UMask=0077",
              "Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"]
    return {
        ENGINEER_SERVICE: "\n".join(["[Unit]", "Description=Subspace Chief Engineer", "StartLimitIntervalSec=0", "",
                            "[Service]", "Type=simple", *common, "Restart=always", "RestartSec=10s",
                            f"ExecStart=/usr/bin/python3 {app}/lib/engineer.py run --config {config}", "",
                            "[Install]", "WantedBy=multi-user.target", ""]),
        DAILY_CHECK: "\n".join(["[Unit]", "Description=Subspace Chief Engineer daily check", "", "[Service]",
                                "Type=oneshot", *common,
                                f"ExecStart=/usr/bin/python3 {app}/lib/engineer.py check --config {config}", ""]),
        DAILY_TIMER: "\n".join(["[Unit]", "Description=Subspace Chief Engineer daily check", "",
                                "[Timer]", "OnCalendar=daily", "Persistent=true", "RandomizedDelaySec=30min", "",
                                "[Install]", "WantedBy=timers.target", ""]),
    }


def payload_source(bootstrap):
    """The host installer's descriptive Subspace source receipt; invalid fields do not stop the install."""
    path = bootstrap / "source.json"
    origin = {"repo": None, "ref": None}
    try:
        record = json.loads(path.read_text())
    except FileNotFoundError:
        return origin
    except (OSError, ValueError):
        record = None
    invalid = []
    if isinstance(record, dict):
        for key, field, expression in (("repo", "repo", GIT_URL), ("ref", "commit", COMMIT_SHA)):
            value = record.get(field)
            if isinstance(value, str) and expression.fullmatch(value):
                origin[key] = value
            elif value is not None:
                invalid.append(field)
    if invalid or not isinstance(record, dict):
        print(f"subspace-fleet: warning: {path} has invalid source data; unreadable fields are unknown.", file=sys.stderr)
    return origin


def settings(cfg, *, home, irc, units, etc, app, bootstrap, stargate_checkout):
    """engineer.json: the fleet, its inputs, each component's source, the units to watch and the IRC sign-in."""
    engineer, stargate = cfg["engineer"], cfg["stargate"]
    components = {
        "subspace": {"checkout": str(bootstrap), **payload_source(bootstrap)},
        "stargate": {"checkout": str(stargate_checkout), "repo": stargate["repo"], "ref": stargate["ref"]},
    }
    if cfg["irc"]["mode"] == "local":
        compose = cfg["irc"]["compose"]
        components["irc"] = {"checkout": str(app / "src" / f"irc-{compose['ref']}"), "repo": compose["repo"],
                             "ref": compose["ref"]}
    repository = engineer["deploymentRepository"]
    return {
        "fleet": cfg["slug"], "stateDir": str(home), "fleetConfig": str(etc / "fleet.json"),
        # Guided setup's answers, there only on a fleet it set up.
        "setupInputs": str(SETUP_INPUTS),
        # The Engineer clones the deployment repository here itself.
        "deploymentRepository": str(home / "deployment") if repository else None,
        "deploymentRepositoryUrl": repository, "components": components, "units": units, "irc": irc,
        "checkIntervalSeconds": engineer["checkIntervalSeconds"], "model": engineer["model"],
    }


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["identity"]:
            require(check_identity(STATE), f"Linux user {USER} is missing.")
            print(f"Linux user {USER} matches its fleet registration.")
        else:
            sudoers, drop_ins = sys.argv[1:]
            SUDOERS, SUDOERS_D = Path(sudoers), Path(drop_ins)
            print(inspect_sudo())
    except (OSError, ValueError) as error:
        sys.exit(str(error))
