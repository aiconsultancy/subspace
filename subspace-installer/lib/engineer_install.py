"""Build the Engineer's settings and manage its sudoers rule; runtime.py provisions the account and units."""

import json
import os
from pathlib import Path
import grp
import pwd
import stat
import sys
import tempfile

from engineer_model import DAILY_CHECK, DAILY_TIMER, ENGINEER_SERVICE, RUNUSER, SUDO
from fleet_validate import COMMIT_SHA, GIT_URL, Invalid, require
import installer_io
from installer_io import ACCOUNT_COLLISION, STATE, installed_exactly, read_protected_record, registration_matches, run, unreadable

# One root-equivalent repair account per VM, with its own sudoers drop-in and nothing else.
USER = "ss-fleet-engineer"
# The model the Engineer will use unless engineer.model names another.
DEFAULT_MODEL = "claude-proxy/claude-opus-5-5"
SUDO_RULE = f"{USER} ALL=(ALL:ALL) NOPASSWD: ALL\n"
SUDOERS = Path("/etc/sudoers")
SUDOERS_D = Path("/etc/sudoers.d")
VISUDO = "/usr/sbin/visudo"
# visudo -c checks a policy's owner (root:root) and mode (0440) as well as its syntax only by default, for
# /etc/sudoers; -f alone skips them, so they are asked for explicitly, for the policy and every file it includes.
POLICY_CHECKS = ("-O", "-P")
# The harmless command that shows the Engineer can use sudo without a password.
PROBE = "/bin/true"
PROBE_TIMEOUT = 30
# The comment-only inclusion probe's name in sudoers.d: staged with a dot first, which sudo ignores (vm/audit.sh
# reports a leftover under either name).
INCLUSION_PROBE = "subspace-engineer-check-"
# Where guided setup (vm/fleet_setup.py) keeps the fleet's answers.
SETUP_INPUTS = Path("/root/fleet")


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
    require(info.st_uid == installer_io.ROOT_UID and not info.st_mode & 0o022,
            f"The Chief Engineer needs {path} to be root-owned and not group- or world-writable.")


def parsed_policy(sudoers):
    checked = run("/usr/bin/env", "LC_ALL=C", VISUDO, "-c", *POLICY_CHECKS, "-f", sudoers, capture=True, timeout=30)
    require(checked.returncode == 0, f"visudo -c refused the sudo policy in {sudoers}: its syntax, owner or mode.")
    return {os.path.normpath(line.removesuffix(": parsed OK")) for line in (checked.stdout or "").splitlines()
            if line.endswith(": parsed OK")}


def require_included(sudoers, path):
    require(os.path.normpath(path) in parsed_policy(sudoers), f"The Chief Engineer needs {sudoers} to include {path}.")


def check_sudoers(*, prove=False):
    """Check sudo's policy and inclusion, using a comment-only probe only on a real run."""
    require(SUDOERS.exists(), f"The Chief Engineer needs sudo's policy {SUDOERS}, which is missing.")
    check_drop_ins()
    path = rule()
    if os.path.lexists(path):
        require_included(SUDOERS, path)
        return True
    if prove:
        # visudo does not report an empty includedir. Never use an access rule as its probe. The comment is written
        # under a dotted name, which sudo ignores, with its final owner and mode, then renamed to an included name,
        # so sudo never sees it partly written; whatever happens, neither name is left.
        names = []
        try:
            with tempfile.NamedTemporaryFile(prefix="." + INCLUSION_PROBE, dir=SUDOERS_D, delete=False) as marker:
                staged = Path(marker.name)
                names += [staged, staged.with_name(staged.name.removeprefix("."))]
                marker.write(b"# Check inclusion of the Chief Engineer's drop-in directory.\n")
                marker.flush()
                os.fchown(marker.fileno(), installer_io.ROOT_UID, installer_io.ROOT_GID)
                os.fchmod(marker.fileno(), 0o440)
                os.fsync(marker.fileno())
            installer_io.publish(*names)
            require_included(SUDOERS, names[1])
        finally:
            for name in names:
                name.unlink(missing_ok=True)
        return True
    parsed_policy(SUDOERS)  # A read-only check cannot prove inclusion of a file that does not exist.
    return False


def check_identity(state):
    """Return False for an absent account; refuse a foreign account or an unreadable registration."""
    try:
        current = pwd.getpwnam(USER)
    except KeyError:
        return False
    try:
        uid = read_protected_record(state / "identity" / USER, uid=installer_io.ROOT_UID)
    except FileNotFoundError:
        uid = None
    except PermissionError:
        raise unreadable(f"Cannot read the registration of Linux user {USER} as a protected file.") from None
    except (OSError, ValueError):
        raise Invalid(f"Linux user {USER} has an unprotected registration. Resolve it before installing.") from None
    require(registration_matches(uid, state / "engineer", current),
            ACCOUNT_COLLISION.format(user=USER))
    return True


GROUP_COLLISION = (f"Linux group {USER} exists without its user. The installer does not adopt it: remove the group or "
                   "resolve the account collision.")


def check_account(state):
    """check_identity, and for an absent user, refuse a same-named group, which useradd --user-group could not make
    and the installer never adopts."""
    if check_identity(state):
        return True
    try:
        grp.getgrnam(USER)
    except KeyError:
        return False
    raise Invalid(GROUP_COLLISION)


def preflight():
    """Check sudo's policy before anything changes, and return whether that proved it includes the drop-in
    directory. Only when sudo or visudo is still to be installed is it left to install.sh, which checks it once they
    are (check-sudo); a dry run without root leaves only what it cannot read."""
    if needs_sudo():
        return False
    # A missing policy is check_sudoers()'s to report, here and after sudo is reinstalled.
    if (SUDOERS.exists() and not os.access(SUDOERS, os.R_OK)
            or SUDOERS_D.exists() and not os.access(SUDOERS_D, os.R_OK | os.X_OK)):
        raise unreadable(f"Cannot read {SUDOERS} or {SUDOERS_D} to check the Chief Engineer's rule.")
    return check_sudoers()


def needs_sudo():
    return any(not os.access(program, os.X_OK) for program in (SUDO[0], VISUDO))


def check_sudo():
    for program in (VISUDO, SUDO[0]):
        require(os.access(program, os.X_OK), f"The Chief Engineer needs sudo: {program} is not executable.")
    check_sudoers(prove=True)


def revoke_sudo():
    """Remove the rule. sudo reads it at each use, so nothing needs a restart."""
    path = rule()
    try:
        path.unlink()
    except FileNotFoundError:
        return
    installer_io.fsync_directory(path.parent)


def keep_sudo():
    """Only a controlled, byte-exact drop-in survives another mutating operation."""
    path = rule()
    if not os.path.lexists(path):
        return
    exact = False
    try:
        check_drop_ins()
        exact = installed_exactly(path, SUDO_RULE, 0o440, installer_io.ROOT_UID, installer_io.ROOT_GID)
    finally:
        if not exact:
            revoke_sudo()


def guard_existing(state, *, check_account=False):
    """With the installer lock held, keep only a verified grant, even for a disabled candidate."""
    path = rule()
    if not check_account and not os.path.lexists(path):
        return False
    ours = False
    try:
        ours = check_identity(state)
        if ours:
            keep_sudo()
        return ours
    finally:
        if not ours:
            revoke_sudo()


def grant_sudo(write):
    """Install the rule through runtime.py's write(), checked by visudo under its dotted temporary name, which
    sudo's includedir skips."""
    def visudo(path):
        checked = run(VISUDO, "-c", "-q", "-f", str(path), timeout=30)
        require(checked.returncode == 0, "visudo refused the Chief Engineer's sudoers rule.")

    check_drop_ins()
    path = rule()
    if not installed_exactly(path, SUDO_RULE, 0o440, installer_io.ROOT_UID, installer_io.ROOT_GID):
        write(path, SUDO_RULE, 0o440, pending=False, durable=True, check=visudo)


def inspect_sudo(sudoers, drop_ins):
    """Read-only inspection of the drop-in, independent of sudo's effective policy."""
    check_drop_ins(drop_ins)
    path = rule(drop_ins)
    require(os.path.lexists(path), f"The Chief Engineer sudo rule is missing: {path}.")
    require(installed_exactly(path, SUDO_RULE, 0o440, installer_io.ROOT_UID, installer_io.ROOT_GID),
            f"{path} differs from the installer's rule. Re-run the installer to restore it.")
    require_included(sudoers, path)
    return f"{path} is the installer's rule, in the policy {sudoers} includes."


def verify_sudo():
    """After the rule is published: sudo's whole policy still parses, and the Engineer runs one harmless command
    through sudo without a password. That proves one command runs noninteractively, not that this drop-in gives
    unrestricted access: a later rule could still narrow it. A failure keeps the rule, which an earlier step chose
    to publish."""
    try:
        require_included(SUDOERS, rule())
    except Invalid as error:
        raise Invalid(f"{error} The Chief Engineer's rule stays. Fix the policy, then re-run the installer.") from None
    require(run("/usr/bin/setsid", "-w", "/usr/bin/timeout", "--signal=KILL", f"{PROBE_TIMEOUT}s",
                RUNUSER, "-u", USER, "--", *SUDO, PROBE, timeout=PROBE_TIMEOUT + 1).returncode == 0,
            f"{USER} cannot run sudo -n {PROBE} without a terminal: a later sudoers rule may require a password "
            "or a terminal. Its rule stays. Fix the policy, then re-run the installer.")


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
        for key, column, expression in (("repo", "repo", GIT_URL), ("ref", "commit", COMMIT_SHA)):
            value = record.get(column)
            if isinstance(value, str) and expression.fullmatch(value):
                origin[key] = value
            elif value is not None:
                invalid.append(column)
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
        elif argv == ["check-sudo"]:
            check_sudo()
        elif argv[:1] == ["inspect"] and len(argv) == 3:
            sudoers, drop_ins = map(Path, argv[1:])
            print(inspect_sudo(sudoers, drop_ins))
        else:
            raise Invalid("Use engineer_install.py guard, identity, check-sudo, or inspect SUDOERS DROP_INS.")
    except (OSError, ValueError) as error:
        sys.exit(str(error))


if __name__ == "__main__":
    main(sys.argv[1:])
