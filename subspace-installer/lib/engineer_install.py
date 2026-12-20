"""Build the Engineer's settings and manage its sudoers rule; runtime.py provisions the account and units."""

import json
import os
from pathlib import Path
import pwd
import secrets
import stat
import subprocess
import sys
import tempfile

from engineer_model import DAILY_CHECK, DAILY_TIMER, ENGINEER_SERVICE, RUNUSER, STATE, SUDO
from fleet_validate import COMMIT_SHA, GIT_URL, Invalid, require, secret_text
from installer_io import account_matches, installed_exactly, run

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
# The harmless command that shows the Engineer can use sudo without a password.
PROBE = "/bin/true"
# Where guided setup (vm/fleet_setup.py) keeps the fleet's answers.
SETUP_INPUTS = Path("/root/fleet")


def irc_identity(cfg):
    irc = cfg["irc"]
    return {"mode": irc["mode"], "host": irc["host"].lower().rstrip("."), "port": irc["port"],
            "tls": irc["tls"], "account": cfg["engineer"]["account"].lower()}


def credentials(cfg, supplied, previous, prune):
    """Reuse a password only for the endpoint and SASL account it was saved for."""
    if not cfg["engineer"]:
        return {} if prune else dict(previous)
    key, identity = IRC_PASSWORD[-1], irc_identity(cfg)
    same = previous.get("identity") == identity
    password = secret_text(supplied, "/".join(IRC_PASSWORD)) if supplied is not None else None
    if password is not None and (same or password != previous.get(key)):
        return {key: password, "generated": False, "identity": identity}
    if same and key in previous and (not prune or previous.get("generated")):
        return dict(previous)
    if identity["mode"] == "local":
        return {key: secrets.token_urlsafe(32), "generated": True, "identity": identity}
    raise Invalid(f"Supply {key} in the {IRC_PASSWORD[0]} secrets directory for this IRC endpoint and account.")


def cached_password(cfg, saved):
    key = IRC_PASSWORD[-1]
    require(saved.get("identity") == irc_identity(cfg) and isinstance(saved.get(key), str),
            "The saved Chief Engineer IRC credential does not match this endpoint and account. Re-run install.sh.")
    return saved[key]


def rule(drop_ins=None):
    """The rule's path, refused if a directory holds it."""
    path = (SUDOERS_D if drop_ins is None else drop_ins) / USER
    require(path.is_symlink() or not path.is_dir(), f"{path} is a directory, not the Chief Engineer's rule.")
    return path


def check_drop_ins(drop_ins=None):
    path = SUDOERS_D if drop_ins is None else drop_ins
    message = f"The Chief Engineer needs the directory {path}."
    try:
        info = path.lstat()
    except FileNotFoundError:
        raise Invalid(message) from None
    require(stat.S_ISDIR(info.st_mode), message)
    require(info.st_uid == ROOT_UID and not info.st_mode & 0o022,
            f"The Chief Engineer needs {path} to be root-owned and not group- or world-writable.")


def parsed_policy(sudoers):
    checked = run("/usr/bin/env", "LC_ALL=C", VISUDO, "-c", "-f", sudoers, capture=True, timeout=30)
    require(checked.returncode == 0, f"visudo -c refused the sudo policy in {sudoers}.")
    return {line.removesuffix(": parsed OK") for line in (checked.stdout or "").splitlines()
            if line.endswith(": parsed OK")}


def require_included(sudoers, path):
    require(str(path) in parsed_policy(sudoers), f"The Chief Engineer needs {sudoers} to include {path}.")


def check_sudoers():
    check_drop_ins()
    path = rule()
    if path.exists() or path.is_symlink():
        require_included(SUDOERS, path)
    else:
        parsed_policy(SUDOERS)  # A read-only plan cannot prove inclusion of a file that does not exist.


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
    if not os.access(VISUDO, os.X_OK):
        raise Deferred("Cannot run visudo to check the Chief Engineer's sudo policy.")
    check_sudoers()


def check_sudo():
    for program in (VISUDO, SUDO[0]):
        require(os.access(program, os.X_OK), f"The Chief Engineer needs sudo: {program} is not executable.")
    check_sudoers()
    path = rule()
    if not (path.exists() or path.is_symlink()):
        # visudo does not report an empty includedir. Probe it with a comment, not an access rule.
        with tempfile.NamedTemporaryFile(prefix="subspace-engineer-check-", dir=SUDOERS_D) as marker:
            marker.write(b"# Check inclusion of the Chief Engineer's drop-in directory.\n")
            marker.flush()
            os.fchmod(marker.fileno(), 0o440)
            require_included(SUDOERS, Path(marker.name))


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


def verify_identity_or_revoke(state):
    ours = False
    try:
        ours = check_identity(state)
        return ours
    finally:
        if not ours:
            revoke_sudo()


def guard_existing(state):
    """With the installer lock held, validate an existing rule even for a disabled candidate."""
    path = rule()
    if (path.exists() or path.is_symlink()) and verify_identity_or_revoke(state):
        keep_sudo()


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


def inspect_sudo(sudoers, drop_ins):
    """Read-only inspection of the drop-in, independent of sudo's effective policy."""
    check_drop_ins(drop_ins)
    path = rule(drop_ins)
    require(path.exists() or path.is_symlink(), f"The Chief Engineer sudo rule is missing: {path}.")
    require(installed_exactly(path, SUDO_RULE, 0o440, ROOT_UID, ROOT_GID),
            f"{path} differs from the installer's rule. Re-run the installer to restore it.")
    require_included(sudoers, path)
    return f"{path} is the installer's rule, in the policy {sudoers} includes."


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


def main(argv, *, state=STATE):
    try:
        if argv == ["identity"]:
            require(check_identity(state), f"Linux user {USER} is missing.")
            print(f"Linux user {USER} matches its fleet registration.")
        elif argv == ["guard"]:
            guard_existing(state)
        else:
            sudoers, drop_ins = map(Path, argv)
            print(inspect_sudo(sudoers, drop_ins))
    except (OSError, ValueError) as error:
        sys.exit(str(error))


if __name__ == "__main__":
    main(sys.argv[1:])
