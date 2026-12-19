"""The installer's side of the Chief Engineer: its IRC credential, settings, units and sudoers rule. Like web.py,
it returns what to install and runtime.py makes the account and writes the files."""

import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys

import engineer_model
from engineer_model import DAILY_CHECK, DAILY_TIMER, ENGINEER_SERVICE, SUDO
from fleet_validate import COMMIT_SHA, GIT_URL, require, secret_text

# One root-equivalent repair account per VM, with its own sudoers drop-in and nothing else.
USER = "ss-fleet-engineer"
IRC_PASSWORD = ("engineer", "irc-password")
# Its settings, with its IRC password and the proxy key, and its OpenCode model profile: <etc>/<name>.json, both
# root's and readable by the Engineer's group alone.
SETTINGS = "engineer"
PROFILE = "engineer-opencode"
FILES = (SETTINGS, PROFILE)
RUNTIME_DIRECTORY = "subspace-fleet-engineer"
SUDO_RULE = f"{USER} ALL=(ALL:ALL) NOPASSWD: ALL\n"
SUDOERS = Path("/etc/sudoers")
SUDOERS_D = Path("/etc/sudoers.d")
VISUDO = "/usr/sbin/visudo"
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
        engineer = {key: secret_text(supplied, f"engineer/{key}"), "generated": False}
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


def check_sudoers():
    require(SUDOERS_D.is_dir() and not SUDOERS_D.is_symlink(), f"The Chief Engineer needs the directory {SUDOERS_D}.")
    sudoers = SUDOERS.read_text() if SUDOERS.is_file() else ""
    require(re.search(rf"(?m)^[@#]includedir[ \t]+{re.escape(str(SUDOERS_D))}/?[ \t]*$", sudoers),
            f"The Chief Engineer needs {SUDOERS} to include {SUDOERS_D} (@includedir {SUDOERS_D}).")
    rule()


def preflight(*, real):
    """Check sudoers now if /etc/sudoers exists (render checks one sudo installs later). Return True when a path
    exists but can't be read, deferring the check to the real run, which refuses instead."""
    if not SUDOERS.exists():
        return False
    if not os.access(SUDOERS, os.R_OK) or SUDOERS_D.exists() and not os.access(SUDOERS_D, os.R_OK | os.X_OK):
        require(not real, f"Cannot read {SUDOERS} or {SUDOERS_D} to check the Chief Engineer's rule.")
        return True
    check_sudoers()
    return False


def check_sudo():
    for program in (VISUDO, SUDO[0]):
        require(os.access(program, os.X_OK), f"The Chief Engineer needs sudo: {program} is not executable.")
    check_sudoers()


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


def unit_files(home, etc, app):
    """{unit: text} for the Engineer's service and daily check. The service depends on no other fleet unit and has
    no sandbox that would stop sudo, so it runs whatever else has failed."""
    config = etc / f"{SETTINGS}.json"
    common = [f"User={USER}", f"WorkingDirectory={home}", "UMask=0077",
              "Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"]
    return {
        ENGINEER_SERVICE: "\n".join(["[Unit]", "Description=Subspace Chief Engineer", "StartLimitIntervalSec=0", "",
                            "[Service]", "Type=simple", *common, "Restart=always", "RestartSec=10s",
                            f"RuntimeDirectory={RUNTIME_DIRECTORY}", "RuntimeDirectoryMode=0711",
                            f"ExecStart=/usr/bin/python3 {app}/lib/engineer.py run --config {config}", "",
                            "[Install]", "WantedBy=multi-user.target", ""]),
        DAILY_CHECK: "\n".join(["[Unit]", "Description=Subspace Chief Engineer daily check", "", "[Service]",
                                "Type=oneshot", *common,
                                f"ExecStart=/usr/bin/python3 {app}/lib/engineer.py check --config {config}", ""]),
        DAILY_TIMER: "\n".join(["[Unit]", "Description=Subspace Chief Engineer daily check", "",
                                "[Timer]", "OnCalendar=daily", "Persistent=true", "RandomizedDelaySec=30min", "",
                                "[Install]", "WantedBy=timers.target", ""]),
    }


def payload_source():
    """The host installer's descriptive Subspace source receipt; invalid fields do not stop the install."""
    path = engineer_model.BOOTSTRAP_CHECKOUT / "source.json"
    origin = {"repo": None, "ref": None}
    try:
        record = json.loads(path.read_text())
    except FileNotFoundError:
        return origin
    except (OSError, ValueError):
        record = None
    fields = (("repo", "repo", GIT_URL), ("ref", "commit", COMMIT_SHA))
    if isinstance(record, dict):
        for key, field, expression in fields:
            value = record.get(field)
            if isinstance(value, str) and expression.fullmatch(value):
                origin[key] = value
    if not isinstance(record, dict) or any(record.get(field) != origin[key] for key, field, _ in fields):
        print(f"subspace-fleet: warning: {path} has invalid source data; unreadable fields are unknown.", file=sys.stderr)
    return origin


def settings(cfg, *, home, irc, units, etc, app, stargate_checkout, model, operators, proxy_key_env):
    """engineer.json: the fleet, its inputs, each component's source, the units to watch, the IRC sign-in, who may
    make requests, and the model: its reference, its OpenCode model profile, and the proxy key with the environment
    variable the profile reads it from."""
    engineer, stargate = cfg["engineer"], cfg["stargate"]
    components = {
        "subspace": {"checkout": str(engineer_model.BOOTSTRAP_CHECKOUT), **payload_source()},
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
        "checkIntervalSeconds": engineer["checkIntervalSeconds"], "model": model,
        "opencodeConfig": str(etc / f"{PROFILE}.json"), "proxyKey": cfg["proxy"]["key"],
        "proxyKeyEnv": proxy_key_env,
        "requestAccounts": engineer["requestAccounts"], "requestOperatorUids": sorted({0, *operators}),
    }
