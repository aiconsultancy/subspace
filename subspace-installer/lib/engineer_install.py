"""The installer's side of the Chief Engineer: its settings, IRC credential, units and sudoers rule. runtime.py
passes in its helpers and paths as a Kit, so this module imports nothing from it."""

from dataclasses import dataclass
import os
from pathlib import Path
import pwd
import re
import secrets
import subprocess
import sys
from typing import Callable

# One root-equivalent repair account per VM, with its own sudoers drop-in and nothing else.
USER = "ss-fleet-engineer"
# Its IRC account. The Engineer's own service checks it as a fleet slug, so it takes no underscore.
ACCOUNT = r"[a-z][a-z0-9-]{0,31}"
IRC_PASSWORD = ("engineer", "irc-password")
SUDO_RULE = f"{USER} ALL=(ALL:ALL) NOPASSWD: ALL\n"
SUDOERS = Path("/etc/sudoers")
SUDOERS_D = Path("/etc/sudoers.d")
VISUDO = "/usr/sbin/visudo"
SUDO = "/usr/bin/sudo"
# Where guided setup (vm/fleet_setup.py) keeps the fleet's answers, and the payload it installs from.
SETUP_INPUTS = Path("/root/fleet")
SETUP_PAYLOAD = Path("/opt/subspace/bootstrap")
# Its model access and local request path: a root-only copy of the proxy client key, which systemd gives its service
# as a credential, and the directory where it makes its request socket, made again at every boot.
PROXY_KEY = "engineer-proxy-key"
SOCKETS = Path("/run/subspace-fleet-engineer")
TMPFILES = Path("/etc/tmpfiles.d/subspace-fleet-engineer.conf")


@dataclass(frozen=True)
class Kit:
    """runtime.py's helpers and paths, built when used so tests can give plain fakes instead."""
    write: Callable
    account: Callable
    json_text: Callable
    read_json: Callable
    require: Callable
    fields: Callable
    pattern: Callable
    boolean: Callable
    channel: Callable
    dedicated_irc_account: Callable
    irc_password: Callable
    service_irc: Callable
    stargate_checkout: Callable
    git_url: str
    model: str
    default_model: str
    etc: Path
    state: Path
    systemd: Path
    app: Path
    prefix: str
    directory: Callable
    model_provider: Callable
    providers: dict
    ergo_account: str


def config(kit, value, irc, agents, medical):
    """The Engineer's settings, or None while it is off (the default)."""
    allowed = "enabled account channel checkIntervalSeconds model deploymentRepository requestAccounts"
    value = kit.fields(value, "engineer", allowed)
    if not kit.boolean(value.get("enabled", False)):
        return None
    kit.require("account" in value, "engineer.account is required when the Chief Engineer is on.")
    account_name = kit.dedicated_irc_account(value["account"], "engineer", irc, agents, ACCOUNT,
                                             [medical["account"]] if medical else [])
    interval = value.get("checkIntervalSeconds", 300)
    kit.require(type(interval) is int and 60 <= interval <= 86400,
                "Engineer checkIntervalSeconds must be between 60 and 86400.")
    model = kit.pattern(value.get("model", kit.default_model), kit.model, "engineer model")
    # Model repair goes through the fleet's own proxy, so the model is one of its providers' models.
    provider, _, name = model.partition("#")[0].partition("/")
    kit.require(provider in kit.providers.values() and name, "The engineer model must be claude-proxy/<model> or "
                "openai-proxy/<model>, with an optional #effort.")
    # The IRC accounts whose requests the Engineer takes; none turns IRC requests off.
    requesters = value.get("requestAccounts", [])
    kit.require(isinstance(requesters, list) and len(requesters) <= 50, "engineer.requestAccounts must list up to 50 "
                "IRC accounts.")
    requesters = [kit.pattern(name, kit.ergo_account, "engineer request account") for name in requesters]
    kit.require(len(set(requesters)) == len(requesters), "engineer.requestAccounts must be unique.")
    services = {person["account"].lower() for person in agents} | {account_name}
    if medical:
        services.add(medical["account"])
    kit.require(not services & set(requesters), "engineer.requestAccounts must name people, not fleet officers or "
                "service accounts.")
    repository = value.get("deploymentRepository")
    return {"account": account_name, "channel": kit.channel(value.get("channel", irc["starbaseChannel"])),
            "checkIntervalSeconds": interval, "model": model, "requestAccounts": requesters,
            "deploymentRepository": None if repository is None else kit.pattern(
                repository, kit.git_url, "engineer deploymentRepository Git URL")}


def snapshot(kit, cfg, supplied, previous, prune):
    """The Engineer's IRC credential. A supplied password wins; local IRC gets a generated one, kept even when
    pruned, which a remote server never takes."""
    engineer = {} if prune and not cfg["engineer"] else dict(previous.get("engineer", {}))
    if not cfg["engineer"]:
        return engineer
    key = IRC_PASSWORD[-1]
    local = cfg["irc"]["mode"] == "local"
    if supplied is not None:
        engineer = {key: supplied.decode("utf-8").removesuffix("\n").removesuffix("\r"), "generated": False}
    elif engineer.get("generated") and not local:
        engineer = {}
    if local and key not in engineer:
        engineer = {key: secrets.token_urlsafe(32), "generated": True}
    kit.require(key in engineer, f"Supply {key} in the engineer secrets directory.")
    kit.irc_password(engineer[key], cfg["irc"], "engineer IRC password")
    return engineer


def rule(kit):
    """The rule's path, refused if a directory holds it."""
    path = SUDOERS_D / USER
    kit.require(path.is_symlink() or not path.is_dir(), f"{path} is a directory, not the Chief Engineer's rule.")
    return path


def check_sudo(kit):
    """Before anything is written: sudo must be installed, and read the drop-in directory the rule goes in."""
    for program in (VISUDO, SUDO):
        kit.require(os.access(program, os.X_OK), f"The Chief Engineer needs sudo: {program} is not executable.")
    sudoers = SUDOERS.read_text() if SUDOERS.is_file() else ""
    kit.require(re.search(rf"(?m)^[@#]includedir[ \t]+{re.escape(str(SUDOERS_D))}/?[ \t]*$", sudoers),
                f"The Chief Engineer needs {SUDOERS} to include {SUDOERS_D} (@includedir {SUDOERS_D}).")
    rule(kit)


def revoke_sudo(kit):
    """Remove the rule. sudo reads it at each use, so nothing needs a restart."""
    rule(kit).unlink(missing_ok=True)


def grant_sudo(kit):
    """Install the rule, checked by visudo under write()'s dotted temporary name, which sudo's includedir skips."""
    def visudo(path):
        checked = subprocess.run([VISUDO, "-c", "-q", "-f", str(path)], check=False,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        kit.require(checked.returncode == 0, "visudo refused the Chief Engineer's sudoers rule.")

    kit.write(rule(kit), SUDO_RULE, 0o440, pending=False, durable=True, check=visudo)


def payload_source(kit):
    """The payload's source.json, written by the host installers (#468, INSTALL.md): repo, an HTTPS URL or null;
    commit, a full SHA or null, returned as ref; localChanges, a boolean or null. Descriptive only: anything missing
    or invalid, such as an SSH URL, is unknown, with a warning, and never stops an install."""
    path = SETUP_PAYLOAD / "source.json"
    origin = {"repo": None, "ref": None}
    if not path.exists():
        return origin
    try:
        record = kit.read_json(path)
    except ValueError:
        record = None
    if not isinstance(record, dict):
        print(f"subspace-fleet: warning: {path} is not a readable JSON object; the Subspace source is unknown.",
              file=sys.stderr)
        return origin
    ignored = []
    for key, field, expression in (("repo", "repo", kit.git_url), ("ref", "commit", r"[0-9a-f]{40}")):
        value = record.get(field)
        if isinstance(value, str) and re.fullmatch(expression, value):
            origin[key] = value
        elif value is not None:
            ignored.append(field)
    if ignored:
        print(f"subspace-fleet: warning: {path} has no HTTPS Git URL or full commit SHA in {' and '.join(ignored)}; "
              "that part of the Subspace source is unknown.", file=sys.stderr)
    return origin


def operator_uids(kit, cfg):
    """Who may make local requests of the Engineer: root and the fleet's operators, as the kernel names them."""
    try:
        return sorted({0, *(pwd.getpwnam(user).pw_uid for user in cfg["operators"])})
    except KeyError:
        kit.require(False, "Every operatorUsers entry must name an existing Linux account.")


def model_access(kit, cfg, model):
    """The Engineer's model settings, its proxy key and its request socket directory.

    The OpenCode template names only the fleet's proxy provider for its model, with the key from the environment:
    no agents, MCP servers or plugins. The key is a root-only file that systemd gives the service as the proxy-key
    credential, rewritten with each render, so it follows the installed key. The socket directory is root's, with
    group ss-fleet-engineer and mode 0731: the Engineer's group may create and remove its socket there (wx) and
    nobody may list it, while others may only pass through (x) to connect to the known socket, which the Engineer
    makes connectable and authorises by SO_PEERCRED."""
    provider, _, name = model.partition("#")[0].partition("/")
    family = next(key for key, value in kit.providers.items() if value == provider)
    template = {"model": model, "providers": {provider: kit.model_provider(cfg, family, [name])}}
    kit.write(kit.etc / "engineer-opencode.json", kit.json_text(template), 0o640, USER)
    kit.write(kit.etc / PROXY_KEY, cfg["proxy"]["key"] + "\n", 0o600)
    kit.directory(SOCKETS, 0o731, "root", USER)
    kit.write(TMPFILES, f"d {SOCKETS} 0731 root {USER} -\n", 0o644)


def units(kit, cfg, credentials, others):
    """The Engineer's settings and units, or nothing while it is off; its account and state stay. Its service depends
    on no other fleet unit and has no sandbox that would stop sudo, so it runs whatever else has failed."""
    path = kit.etc / "engineer.json"
    engineer = cfg["engineer"]
    if engineer is None:
        for stale in (path, kit.etc / "engineer-opencode.json", kit.etc / PROXY_KEY, TMPFILES):
            stale.unlink(missing_ok=True)
        return []
    home = kit.account(USER, kit.state / "engineer")
    stargate = cfg["stargate"]
    components = {
        "subspace": {"checkout": str(SETUP_PAYLOAD), **payload_source(kit)},
        "stargate": {"checkout": str(kit.stargate_checkout(stargate["ref"])), "repo": stargate["repo"],
                     "ref": stargate["ref"]},
    }
    if cfg["irc"]["mode"] == "local":
        compose = cfg["irc"]["compose"]
        components["irc"] = {"checkout": str(kit.app / "src" / f"irc-{compose['ref']}"), "repo": compose["repo"],
                             "ref": compose["ref"]}
    repository = engineer["deploymentRepository"]
    service, daily = f"{kit.prefix}engineer.service", f"{kit.prefix}engineer-daily"
    command = f"/usr/bin/python3 {kit.app}/lib/engineer.py {{}} --config {path}"
    settings = {
        "fleet": cfg["slug"], "stateDir": str(home), "fleetConfig": str(kit.etc / "fleet.json"),
        # Guided setup's answers, there only on a fleet it set up.
        "setupInputs": str(SETUP_INPUTS),
        # The Engineer clones the deployment repository here itself.
        "deploymentRepository": str(home / "deployment") if repository else None,
        "deploymentRepositoryUrl": repository, "components": components,
        "units": [*others, service, f"{daily}.service", f"{daily}.timer"],
        "irc": kit.service_irc(cfg, engineer["account"], engineer["channel"], credentials[IRC_PASSWORD[-1]]),
        "checkIntervalSeconds": engineer["checkIntervalSeconds"], "model": engineer["model"],
        "modelProxyPort": cfg["proxy"]["port"], "requestAccounts": engineer["requestAccounts"],
        "requestOperatorUids": operator_uids(kit, cfg),
    }
    kit.write(path, kit.json_text(settings), 0o640, USER)
    model_access(kit, cfg, engineer["model"])
    common = [f"User={USER}", f"WorkingDirectory={home}", "UMask=0077",
              "Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
              f"LoadCredential=proxy-key:{kit.etc / PROXY_KEY}"]
    kit.write(kit.systemd / service, "\n".join([
        "[Unit]", "Description=Subspace Chief Engineer", "StartLimitIntervalSec=0", "",
        "[Service]", "Type=simple", *common, "Restart=always", "RestartSec=10s",
        f"ExecStart={command.format('run')}", "", "[Install]", "WantedBy=multi-user.target", "",
    ]), 0o644)
    kit.write(kit.systemd / f"{daily}.service", "\n".join([
        "[Unit]", "Description=Subspace Chief Engineer daily check", "",
        "[Service]", "Type=oneshot", *common, f"ExecStart={command.format('check')}", "",
    ]), 0o644)
    kit.write(kit.systemd / f"{daily}.timer", "\n".join([
        "[Unit]", "Description=Subspace Chief Engineer daily check", "",
        "[Timer]", "OnCalendar=daily", "Persistent=true", "RandomizedDelaySec=30min", "",
        "[Install]", "WantedBy=timers.target", "",
    ]), 0o644)
    return [service, f"{daily}.service", f"{daily}.timer"]
