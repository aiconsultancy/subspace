"""Build the Engineer's settings and manage its sudoers rule; runtime.py provisions the account and units."""

import hashlib
import json
import os
from pathlib import Path
import pwd
import secrets
import stat
import sys
import tempfile

from engineer_model import DAILY_CHECK, DAILY_TIMER, ENGINEER_SERVICE, RUNUSER, SUDO
from fleet_validate import COMMIT_SHA, GIT_URL, Invalid, require, secret_text
from installer_io import ACCOUNT_COLLISION, STATE, installed_exactly, read_protected_record, run

# One root-equivalent repair account per VM, with its own sudoers drop-in and nothing else.
USER = "ss-fleet-engineer"
IRC_PASSWORD = ("fleet-engineer", "irc-password")
# The model the Engineer will use unless engineer.model names another.
DEFAULT_MODEL = "claude-proxy/claude-opus-5-5"
SUDO_RULE = f"{USER} ALL=(ALL:ALL) NOPASSWD: ALL\n"
SUDOERS = Path("/etc/sudoers")
SUDOERS_D = Path("/etc/sudoers.d")
ROOT_UID = ROOT_GID = 0
IDENTITY_ROOT = Path("/")
VISUDO = "/usr/sbin/visudo"
# visudo -c checks a policy's owner (root:root) and mode (0440) as well as its syntax only by default, for
# /etc/sudoers; -f alone skips them, so they are asked for explicitly, for the policy and every file it includes.
POLICY_CHECKS = ("-O", "-P")
# The harmless command that shows the Engineer can use sudo without a password.
PROBE = "/bin/true"
PROBE_TIMEOUT = 30
# Where guided setup (vm/fleet_setup.py) keeps the fleet's answers.
SETUP_INPUTS = Path("/root/fleet")


def irc_identity(cfg):
    irc = cfg["irc"]
    return {"mode": irc["mode"], "host": irc["host"].lower().rstrip("."), "port": irc["port"],
            "tls": irc["tls"], "account": cfg["engineer"]["account"].lower()}


def credentials(cfg, supplied, previous, prune):
    """Bind cached sign-in to its IRC identity and never send a local password to a remote server."""
    key = IRC_PASSWORD[-1]
    old, old_identity = previous.get(key), previous.get("identity") or {}
    old_account = old_identity.get("account")
    local = set(previous.get("localPasswordHashes", ()))
    local_accounts = set(previous.get("seededLocalAccounts", ()))

    def digest(password):
        return hashlib.sha256(password.encode()).hexdigest()

    if old is not None and old_identity.get("mode") != "remote":
        local.add(digest(old))  # Before provenance was recorded, treat any unbound cache entry as local.
    if old is not None and old_identity.get("mode") == "local" and old_account:
        local_accounts.add(old_account)
    if not cfg["engineer"]:
        saved = {} if prune else dict(previous)
    else:
        identity = irc_identity(cfg)
        same_endpoint, is_local = old_identity == identity, identity["mode"] == "local"
        seeded = is_local and old_identity.get("mode") == "local" and old_account == identity["account"]
        password = secret_text(supplied, "/".join(IRC_PASSWORD)) if supplied is not None else None
        # A remote server never gets a password used on local IRC, nor one saved for another endpoint.
        if not is_local:
            candidate = password if password is not None else old if same_endpoint else None
            require(candidate is None or digest(candidate) not in local,
                    f"The Chief Engineer's password was used on local IRC. Supply {key} in the {IRC_PASSWORD[0]} "
                    "secrets directory with the remote server's credential.")
            require(candidate is None or same_endpoint or candidate != old,
                    "The supplied Chief Engineer IRC password matches the credential saved for the previous "
                    f"endpoint; supply this server's password in {'/'.join(IRC_PASSWORD)}.")
        # The record: supplied, kept, generated for local IRC, or refused.
        kept = (seeded if is_local else same_endpoint) and old is not None and (not prune or previous.get("generated"))
        if password is not None:
            saved = {key: password, "generated": False, "identity": identity}
        elif kept:
            saved = {**previous, "identity": identity}
        elif is_local:
            # Ergo seeds an account once and never rotates its password, so only a new local account gets one.
            require(not seeded and identity["account"] not in local_accounts,
                    "The Chief Engineer's local IRC account was already seeded, and local IRC does not rotate: "
                    f"keep {key} in the {IRC_PASSWORD[0]} secrets directory when pruning, or supply its existing password.")
            saved = {key: secrets.token_urlsafe(32), "generated": True, "identity": identity}
        else:
            raise Invalid(f"Supply {key} in the {IRC_PASSWORD[0]} secrets directory for this IRC endpoint and account.")
        if is_local:
            local.add(digest(saved[key]))
            local_accounts.add(identity["account"])
    if local:
        saved["localPasswordHashes"] = sorted(local)
    if local_accounts:
        saved["seededLocalAccounts"] = sorted(local_accounts)
    return saved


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
    if path.exists() or path.is_symlink():
        require_included(SUDOERS, path)
        return True
    if prove:
        # visudo does not report an empty includedir. Never use an access rule as its probe.
        with tempfile.NamedTemporaryFile(prefix="subspace-engineer-check-", dir=SUDOERS_D) as marker:
            marker.write(b"# Check inclusion of the Chief Engineer's drop-in directory.\n")
            marker.flush()
            os.fchmod(marker.fileno(), 0o440)
            require_included(SUDOERS, Path(marker.name))
        return True
    parsed_policy(SUDOERS)  # A read-only check cannot prove inclusion of a file that does not exist.
    return False


class Deferred(Invalid):
    """A plan cannot read an input that the real run must check."""


def check_identity(state):
    """Return False for an absent account; refuse a foreign account or an unreadable registration."""
    try:
        current = pwd.getpwnam(USER)
    except KeyError:
        return False
    try:
        uid = read_protected_record(state / "identity" / USER, uid=ROOT_UID, root=IDENTITY_ROOT)
    except FileNotFoundError:
        uid = None
    except PermissionError:
        error = Deferred if os.geteuid() != 0 else Invalid
        raise error(f"Cannot read the registration of Linux user {USER} as a protected file.") from None
    except (OSError, ValueError):
        raise Invalid(f"Linux user {USER} has an unprotected registration. Resolve it before installing.") from None
    require(uid == str(current.pw_uid) and current.pw_dir == str(state / "engineer"),
            ACCOUNT_COLLISION.format(user=USER))
    return True


def preflight():
    """Check sudo's policy before anything changes, and return whether that proved it includes the drop-in
    directory. Only when sudo or visudo is still to be installed is it left to install.sh, which checks it once they
    are (check-sudo); a dry run without root leaves only what it cannot read."""
    if needs_sudo():
        return False
    # A missing policy is check_sudoers()'s to report, here and after sudo is reinstalled.
    if (SUDOERS.exists() and not os.access(SUDOERS, os.R_OK)
            or SUDOERS_D.exists() and not os.access(SUDOERS_D, os.R_OK | os.X_OK)):
        error = Deferred if os.geteuid() != 0 else Invalid
        raise error(f"Cannot read {SUDOERS} or {SUDOERS_D} to check the Chief Engineer's rule.")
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


def guard_existing(state, *, check_account=False):
    """With the installer lock held, keep only a verified grant, even for a disabled candidate."""
    path = rule()
    if not check_account and not (path.exists() or path.is_symlink()):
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
    try:
        require_included(SUDOERS, rule())
    except Invalid as error:
        raise Invalid(f"{error} The Chief Engineer's rule stays. Fix the policy, then re-run the installer.") from None
    require(run(RUNUSER, "-u", USER, "--", *SUDO, PROBE, timeout=PROBE_TIMEOUT).returncode == 0,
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
