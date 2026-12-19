"""The installer's side of the Chief Engineer: its IRC credential, settings, units and sudoers rule. Like web.py,
it returns what to install and runtime.py makes the account and writes the files."""

from contextlib import nullcontext
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys

from agent_files import private_directory, private_file
from toolchains import Invalid, require

# One root-equivalent repair account per VM, with its own sudoers drop-in and nothing else.
USER = "ss-fleet-engineer"
# Its IRC account. The Engineer's own service checks it as a fleet slug, so it takes no underscore.
ACCOUNT = r"[a-z][a-z0-9-]{0,31}"
IRC_PASSWORD = ("engineer", "irc-password")
# The model the Engineer will use unless engineer.model names another.
DEFAULT_MODEL = "claude-proxy/claude-opus-5-5"
SUDO_RULE = f"{USER} ALL=(ALL:ALL) NOPASSWD: ALL\n"
SUDOERS = Path("/etc/sudoers")
SUDOERS_D = Path("/etc/sudoers.d")
VISUDO = "/usr/sbin/visudo"
SUDO = "/usr/bin/sudo"
# Where guided setup (vm/fleet_setup.py) keeps the fleet's answers, and the payload it installs from.
SETUP_INPUTS = Path("/root/fleet")
SETUP_PAYLOAD = Path("/opt/subspace/bootstrap")


def credentials(cfg, directory, previous, prune):
    """The Engineer's IRC credential, from <directory>/engineer/irc-password when supplied. Without one, a local
    server's generated password is kept, or made; a remote server takes only a supplied one. A prune keeps only a
    generated password. runtime.py checks the password against the server's rules."""
    if not cfg["engineer"]:
        return {} if prune else dict(previous)
    key, supplied = IRC_PASSWORD[-1], None
    with private_directory(directory) if directory else nullcontext() as root:
        if root is not None:
            with private_directory(IRC_PASSWORD[0], root) as engineer_dir:
                if engineer_dir is not None:
                    supplied = private_file(key, optional=True, dir_fd=engineer_dir)
    engineer = {} if prune and not previous.get("generated") else dict(previous)
    local = cfg["irc"]["mode"] == "local"
    if supplied is not None:
        engineer = {key: supplied.decode("utf-8").removesuffix("\n").removesuffix("\r"), "generated": False}
    elif engineer.get("generated") and not local:
        engineer = {}
    if local and key not in engineer:
        engineer = {key: secrets.token_urlsafe(32), "generated": True}
    require(key in engineer, f"Supply {key} in the engineer secrets directory.")
    return engineer


def rule():
    """The rule's path, refused if a directory holds it."""
    path = SUDOERS_D / USER
    require(path.is_symlink() or not path.is_dir(), f"{path} is a directory, not the Chief Engineer's rule.")
    return path


def check_sudo(identity_ok):
    """Before anything is written: sudo is installed and reads the drop-in directory the rule goes in, and an
    existing ss-fleet-engineer is this fleet's (identity_ok). A re-created account loses the rule at once."""
    for program in (VISUDO, SUDO):
        require(os.access(program, os.X_OK), f"The Chief Engineer needs sudo: {program} is not executable.")
    require(SUDOERS_D.is_dir() and not SUDOERS_D.is_symlink(), f"The Chief Engineer needs the directory {SUDOERS_D}.")
    sudoers = SUDOERS.read_text() if SUDOERS.is_file() else ""
    require(re.search(rf"(?m)^[@#]includedir[ \t]+{re.escape(str(SUDOERS_D))}/?[ \t]*$", sudoers),
            f"The Chief Engineer needs {SUDOERS} to include {SUDOERS_D} (@includedir {SUDOERS_D}).")
    rule()
    if not identity_ok:
        revoke_sudo()
        raise Invalid(f"Linux user {USER} is outside this fleet, so its sudo rule was removed. Resolve the account "
                      "collision.")


def revoke_sudo():
    """Remove the rule. sudo reads it at each use, so nothing needs a restart."""
    rule().unlink(missing_ok=True)


def grant_sudo(write):
    """Install the rule through runtime.py's write(), checked by visudo under its dotted temporary name, which
    sudo's includedir skips."""
    def visudo(path):
        checked = subprocess.run([VISUDO, "-c", "-q", "-f", str(path)], check=False,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        require(checked.returncode == 0, "visudo refused the Chief Engineer's sudoers rule.")

    write(rule(), SUDO_RULE, 0o440, pending=False, durable=True, check=visudo)


def payload_source(git_url):
    """The payload's source.json, written by the host installers (#468, INSTALL.md): repo, an HTTPS URL or null;
    commit, a full SHA or null, returned as ref; localChanges, a boolean or null. Descriptive only: anything missing
    or invalid, such as an SSH URL, is unknown, with a warning, and never stops an install."""
    path = SETUP_PAYLOAD / "source.json"
    origin = {"repo": None, "ref": None}
    if not path.exists():
        return origin
    try:
        record = json.loads(path.read_text())
    except (OSError, ValueError):
        record = None
    if not isinstance(record, dict):
        print(f"subspace-fleet: warning: {path} is not a readable JSON object; the Subspace source is unknown.",
              file=sys.stderr)
        return origin
    ignored = []
    for key, field, expression in (("repo", "repo", git_url), ("ref", "commit", r"[0-9a-f]{40}")):
        value = record.get(field)
        if isinstance(value, str) and re.fullmatch(expression, value):
            origin[key] = value
        elif value is not None:
            ignored.append(field)
    if ignored:
        print(f"subspace-fleet: warning: {path} has no HTTPS Git URL or full commit SHA in {' and '.join(ignored)}; "
              "that part of the Subspace source is unknown.", file=sys.stderr)
    return origin


def unit_files(home, config, app, prefix):
    """{unit: text} for the Engineer's service and daily check. The service depends on no other fleet unit and has
    no sandbox that would stop sudo, so it runs whatever else has failed."""
    service, daily = f"{prefix}engineer.service", f"{prefix}engineer-daily"
    command = f"/usr/bin/python3 {app}/lib/engineer.py {{}} --config {config}"
    common = [f"User={USER}", f"WorkingDirectory={home}", "UMask=0077",
              "Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"]
    return {
        service: "\n".join(["[Unit]", "Description=Subspace Chief Engineer", "StartLimitIntervalSec=0", "",
                            "[Service]", "Type=simple", *common, "Restart=always", "RestartSec=10s",
                            f"ExecStart={command.format('run')}", "", "[Install]", "WantedBy=multi-user.target", ""]),
        f"{daily}.service": "\n".join(["[Unit]", "Description=Subspace Chief Engineer daily check", "", "[Service]",
                                       "Type=oneshot", *common, f"ExecStart={command.format('check')}", ""]),
        f"{daily}.timer": "\n".join(["[Unit]", "Description=Subspace Chief Engineer daily check", "",
                                     "[Timer]", "OnCalendar=daily", "Persistent=true", "RandomizedDelaySec=30min", "",
                                     "[Install]", "WantedBy=timers.target", ""]),
    }


def settings(cfg, home, irc, units, etc, app, stargate_checkout, git_url):
    """engineer.json: the fleet, its inputs, each component's source, the units to watch and the IRC sign-in."""
    engineer, stargate = cfg["engineer"], cfg["stargate"]
    components = {
        "subspace": {"checkout": str(SETUP_PAYLOAD), **payload_source(git_url)},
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
