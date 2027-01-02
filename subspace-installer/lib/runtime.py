#!/usr/bin/python3
"""Validate fleet inputs and converge the system configuration."""

import argparse
import base64
import contextlib
from contextvars import ContextVar
from dataclasses import dataclass, replace
from contextlib import nullcontext
import difflib
import fcntl
import grp
import hashlib
import hmac
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import shlex
import shutil
import signal
import socket
import ssl
import stat
import struct
import subprocess
import sys
import tempfile
import time
from typing import NamedTuple
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import durable_file
import engineer_admission
import engineer_grant
import people
from fleet_validate import LINUX_USER, linux_users
from agent_files import staged_json_text, read_staged_json
from agent_files import collect_cloud, private_directory, private_file, provision_cloud, write_private
import agentsview
import crew_mapping
import engineer_credentials
import engineer_git
import engineer_install
import engineer_model
import engineer_observe
from fleet_proxy import PROXY_KEY_ENV
import engineer_source
import installer_io
import fleet_records
import fleet_checkout
import fleet_job
import irc_accounts
from github_policy import github_repository, github_repository_key, officer_github_repositories, trusted_merge_authors
import memory
import mockups
import nett_install
import network
import officer_code
import roles
from roles import API_SKILL_MISSING, add_request_guidance, default_permissions
from roles import github_officer_operations, provision_role, role_documents
from roles import provision_workspace, workspace_documents, workspace_reads
import screenshots
import suco
import sessions
import standard_channels
import stargate_source as stargate_source_tools
from stargate_source import Feature, StargateFeatures
import toolchains
import usage_check
import fleet_sections
from engineer_trust import read_trusted
from fleet_sections import (ERGO_ACCOUNT, GATEWAY_UNIT, RETIRED_UNITS, STARGATE_API_PORT,
                            UNITS, STARGATE_REPO, gateway_group, gateway_unit, gateway_unit_argv, irc_config,
                            fleet_context, is_public_stargate, launch_record_command, not_standard, source_checkout,
                            stargate_config)
from fleet_validate import (ERGO_SERVICE_NAMES, HTTPS_GIT_URL, IRC_ACCOUNT, MAX_ALLOWED_IRC_ACCOUNTS, PROBE_TIMEOUT,
                            mapping, remote_irc_password, secret_text, LOOPBACK, LOOPBACK_HOSTS, PROXY_PORT, UUID, Invalid, absolute_file, boolean,
                            channel, checked_name, fields, fleet_member_id, host, ip, irc_account_name, port, require,
                            string, url)
import web
from workspaces import RESTORE_STEP_SECONDS, crew_worktree, limited, prepare_workspaces, prune_worktrees, step_limit


APP, ETC, STATE = installer_io.APP, installer_io.ETC, installer_io.STATE
SYSTEMD = installer_io.SYSTEMD
TRACK_INSTALL_CHANGES = ContextVar("track_install_changes", default=True)
PREFIX = "subspace-fleet-"
PRIMARY_GATEWAY = f"{PREFIX}gateway.service"
GATEWAY = "ss-fleet-gateway"
PROXY = "ss-fleet-proxy"
VIEW = "ss-fleet-view"
VIEW_READER = "ss-fleet-view-reader"
REPOS = "ss-fleet-repos"
MEDICAL = "ss-fleet-medical"
SENTRY_TOKEN = ("medical", "sentry-auth-token")
MEDICAL_IRC_PASSWORD = ("medical", "irc-password")
# IRC sign-in with certificates (SASL EXTERNAL, irc.auth "certificate"): one owner-only PEM bundle per officer,
# a certificate and its private key, owned by the gateway user that serves the officer. Stargate reads it
# as clientPemFile. An operator may supply one as <secrets-dir>/<officer-id>/irc-client.pem.
IRC_CERTS = ETC / "irc-certs"
IRC_CLIENT_PEM = "irc-client.pem"
# Stargate's own limits for clientPemFile (src/irc/client-pem.ts): at most 64 KiB, a certificate whose first
# one matches an unencrypted private key in one of these PEM forms.
IRC_PEM_BYTES = 64 * 1024
IRC_PEM_CERTIFICATE = re.compile(r"-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----")
IRC_PEM_KEY = re.compile(r"-----BEGIN (PRIVATE KEY|EC PRIVATE KEY|RSA PRIVATE KEY)-----[\s\S]*?-----END \1-----")
# Stargate's agent dispatch defaults (docs/agent-dispatch.md), each overridable under agentDispatch.
DISPATCH_DEFAULTS = {"pollIntervalSeconds": 120, "answerTimeoutSeconds": 300,
                     "retryLadderSeconds": [3600, 10800, 21600, 43200]}
# The gateway variable holding the rear admiral agent's API bearer; Stargate's configuration names only the variable.
DISPATCH_TOKEN_ENV = "SUBSPACE_DISPATCH_TOKEN"
JWT = r"[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+"
# Captains answer dispatch offers with Stargate's fleet plugin, through a per-captain socket that the gateway
# owns under STATE/fleet-control/<captain-id>/.
DISPATCH_GRANT = {"action": "fleet_answer_offer", "resource": "*", "effect": "allow"}
FLEET_ACTIONS = ("fleet_verify_instruction", "fleet_dispatch", "fleet_status", "fleet_review", "fleet_answer_offer",
                 "fleet_peer_message", "fleet_timer")
FIREWALL = f"{PREFIX}firewall.service"
# The shared toolchain store and the fleet's mise configuration (lib/toolchains.py). Fleet services that run no
# officer's tools keep this environment; officers and crew run theirs with toolchains.officer_environment.
TOOL_HOME = toolchains.SHARED
TOOL_ENV = {"MISE_DATA_DIR": str(TOOL_HOME), "MISE_GLOBAL_CONFIG_FILE": str(ETC / "toolchains.toml"),
            "MISE_SYSTEM_CONFIG_DIR": str(TOOL_HOME / "system-config")}
FLEET_PATH = f"{APP}/bin:{TOOL_HOME}/shims:/usr/local/bin:/usr/bin:/bin"
OUTBOUND_HELP = ("Open outbound HTTPS (TCP 443) from the VM to github.com and *.githubusercontent.com, "
                 "download.docker.com and the package mirror in /etc/apt (HTTP, TCP 80, unless it uses HTTPS), in "
                 "the VM's network security group, firewall or proxy settings, then run setup again.")
STARGATE_MAIN = stargate_source_tools.ENTRYPOINT
# Read by the release check and the Chief Engineer without executing the installer.
STARGATE_DEFAULT = "latest"
# Legacy snapshots with neither an explicit nor a resolved ref used this version. Keep offline validation and
# reapply deterministic for them. A normal install or upgrade resolves the public release in checked_install.
STARGATE_RELEASE = "v0.57.0"
STARGATE_REF = "9e99375e94ca858f136aaec3af888f2e39ede340"
SIGNED_CREW_PLUGIN = "plugins/opencode/github"
# A hosted Subspace API (api.enrolment): Stargate's subspaceAgents section, its signing proxy and its MCP bridge,
# first in this commit; a checkout has them when it has SUBSPACE_AGENTS_FILE. Releases up to v0.43 lack them.
SUBSPACE_AGENTS_COMMIT = "5630a5ce9ca1e7cd533bc7a5ab951bb4681757be"
SUBSPACE_AGENTS_FILE = "src/subspace/bridge.ts"
# Each officer's signing-proxy socket, in a directory of its own that admits the gateway and the officer's
# engine group only. /run is emptied at boot, so a tmpfiles.d entry makes the directories again.
AGENT_SOCKETS = fleet_sections.RUN_ROOT / "agents"
AGENT_TMPFILES = Path("/etc/tmpfiles.d/subspace-fleet-agents.conf")
RUN_TMPFILES = Path("/etc/tmpfiles.d/subspace-fleet-run.conf")
OFFICER_EXPORT_TMPFILES = Path("/etc/tmpfiles.d/subspace-fleet-file-exports.conf")
ENROLMENT_TOKEN = "subspace-enrolment-token"
ENROLMENT_TOKEN_TEXT = r"senr1\.[A-Za-z0-9_-]{64}"
SUBSPACE_API_PORT = 3000
SUBSPACE_AGENT_API_PORT = 3001
SUBSPACE_DATABASE_PORT = 5432
# The mockup publisher's service (subspace-fleet-preview-publisher.service).
PREVIEW_PUBLISHER = "preview-publisher"
# The OpenCode engines' allocated loopback ports, under STATE.
ENGINE_PORTS = "engine-ports.json"
# Matches the Ergo container's service group in subspace-irc/Dockerfile.
ERGO_GID = 10001
FAMILIES = {"claude": "claude-sonnet-5-5", "codex": "gpt-5.4"}
# Each officer role's default harness model and reasoning effort; fleet.json's harness and its captain and
# rearAdmiral blocks override them.
OFFICER_DEFAULTS = {
    "rear_admiral": {"family": "claude", "model": "claude-fable-5-2", "effort": "high"},
    "captain": {"family": "claude", "model": "claude-opus-5-6", "effort": "xhigh"},
}
# The Engineer repairs with a captain's default model unless engineer.model names another.
ENGINEER_DEFAULT_MODEL = OFFICER_DEFAULTS["captain"]
# OpenCode 2.3.2 compacts at the input window minus its default 15% reserve (at least 16,000).
# An input window of 941,176 yields an 800,000-token ceiling for Opus and Sol.
# Keep Fable's 750,000-token ceiling and the default reserve on shared engines.
OPUS_SOL_COMPACTION_INPUT_LIMIT = 941_176
LONG_CONTEXT_MODELS = {
    "claude-fable-5-2": (1_000_000, 882_352),
    "claude-opus-5-5": (1_000_000, OPUS_SOL_COMPACTION_INPUT_LIMIT),
    "claude-opus-5-6": (1_000_000, OPUS_SOL_COMPACTION_INPUT_LIMIT),
    "gpt-6.2-sol": (1_050_000, OPUS_SOL_COMPACTION_INPUT_LIMIT),
}
OPENCODE_PDF_MODELS = {
    ("claude", "claude-fable-5-2"),
    ("claude", "claude-opus-5-5"),
    ("claude", "claude-opus-5-6"),
    ("claude", "claude-sonnet-5-5"),
    ("codex", "gpt-6.2-sol"),
}
# The harness block for each role, under fleet.json's harness.
ROLE_HARNESS = {"rear_admiral": "rearAdmiral", "captain": "captain"}
# Reasoning efforts per harness and family. OpenCode spells each as a variant of the model, which it derives
# from the provider package (Variant.resolve): anthropic-compatible gives Claude low to max, and
# openai-compatible responses gives low, medium and high. Stargate's Claude Agent SDK backend takes effort.
EFFORTS = {
    ("opencode", "claude"): ("low", "medium", "high", "xhigh", "max"),
    ("opencode", "codex"): ("low", "medium", "high"),
    ("claude-sdk", "claude"): ("low", "medium", "high", "xhigh", "max"),
}
# The compatible Responses provider omits extra-high from its fallback
# catalogue. These models accept it, so offer it explicitly for them.
CODEX_XHIGH_MODELS = frozenset(("gpt-5.4", "gpt-6.2-sol"))
# OpenCode provider IDs per model family, as in Stargate's OpenCode template.
PROVIDERS = {"claude": "claude-proxy", "codex": "openai-proxy"}
USAGE_GUARD_DEFAULTS = {"warning": 20, "cutoff": 10}
USAGE_GUARD_MODELS = {
    "claude": ["claude/", "claude-proxy/", "anthropic/"],
    "codex": ["codex/", "codex-proxy/", "openai-proxy/", "openai/gpt-", "openai/codex"],
}
USAGE_GUARD_SOURCE = "src/backends/quota/usage-guard.ts"
USAGE_COLLECTOR = "usage-collect"
USAGE_COLLECTOR_UNITS = (f"{PREFIX}{USAGE_COLLECTOR}.service", f"{PREFIX}{USAGE_COLLECTOR}.timer")
USAGE_SNAPSHOT_DIR = f"{PREFIX}usage"
USAGE_SNAPSHOT = Path("/run") / USAGE_SNAPSHOT_DIR / "balances.json"
QUOTA_MANAGEMENT_KEY = "quota-management-key"
USAGE_COLLECTOR_CONFIG = "usage-collector.json"
USAGE_COLLECTOR_FILES = (USAGE_COLLECTOR_CONFIG, QUOTA_MANAGEMENT_KEY)
PROXY_CUTOVER = "cutover"

MODEL = r"[a-zA-Z0-9][a-zA-Z0-9._/:#-]{0,127}"
SESSIONS = ETC / "sessions"
INSTALL_LOCK = Path("/run/lock/subspace-fleet.lock")
INSTALL_LOCK_OWNER = 0  # root: the maintenance units run as root, like install.sh (a test seam, not a setting)
# install.sh's exit once the new Stargate gateway is active and a later step failed: retried, never rolled back.
POST_ACTIVATION_EXIT = 76
# install.sh's exit when a failure before the commit point left candidate gateways it could not confirm stopped
# (stop_gateways): guided setup keeps the metadata revocations in place.
CLEANUP_INCOMPLETE_EXIT = 77
DEMO_OVERLAY_USER = "subspace-local-network"
# Where each captain's sessions start: "workspace", the directory above its repositories (the default), or
# "repository", its checkout of the first repository, as before. ETC/session-roots.json keeps each root.
ROOT_MODES = ("workspace", "repository")
MESIJ = APP / "bin/mesij"
CREW_ID = r"[a-z0-9][a-z0-9_-]{0,31}"
# Stargate's crew plugin accepts up to nine repositories and fifty member contexts per captain.
MAX_CREW_REPOSITORIES = 9
MAX_CREW_CONTEXTS = 50
# The captain's pinned root needs the crew tools; Stargate checks ownership on every call.
CREW_GRANTS = [
    *({"action": action, "resource": "*", "effect": "allow"} for action in ("stargate_crew", "stargate_mail", "stargate_history")),
    {"action": "stargate_model", "resource": "get", "effect": "allow"},
]
CREW_EFFORT_GRANTS = [{"action": "stargate_model", "resource": operation, "effect": "allow"}
                     for operation in ("inspect", "effort")]


def open_json(path, private):
    flags = os.O_RDONLY | os.O_NONBLOCK
    if private:
        flags |= os.O_NOFOLLOW
    with os.fdopen(os.open(path, flags), encoding="utf-8") as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode), f"Expected a regular file at {path}.")
        if private:
            require(info.st_mode & 0o077 == 0, f"Set private permissions on {path} (chmod 600).")
        return json.load(stream)


def read_json(path, private=False):
    try:
        return open_json(path, private)
    except (OSError, ValueError) as error:
        if isinstance(error, Invalid):
            raise
        raise Invalid(f"Cannot read JSON from {path}.") from None


def read_protected_cache(path, *, missing_ok=True):
    """read_json for the root-owned credential cache, a JSON object: an absent cache is empty, its visible and opened
    metadata are checked before it is read, and a non-root plan that cannot read it defers (installer_io.unreadable)."""
    def protected(info):
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != installer_io.ROOT_UID
                or stat.S_IMODE(info.st_mode) not in (0o400, 0o600)):
            raise Invalid(f"Expected a root-owned regular credential cache at {path}, with mode 0600 or 0400.")

    try:
        try:
            protected(path.lstat())
        except FileNotFoundError:
            if missing_ok:
                return {}
            raise
        flags = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW | os.O_CLOEXEC
        fd = os.open(path, flags)
        try:
            protected(os.fstat(fd))
            with os.fdopen(fd, encoding="utf-8", closefd=False) as stream:
                return mapping(json.load(stream), "credential cache")
        finally:
            os.close(fd)
    except PermissionError:
        raise installer_io.unreadable(f"Cannot read the protected credential cache at {path}.") from None
    except Invalid:
        raise
    except (OSError, ValueError):
        raise Invalid(f"Cannot read the protected credential cache at {path}.") from None


def pattern(value, expression, label):
    return checked_name(value, expression, label)


def ergo_password(value):
    value = string(value, "Ergo password", 72)
    require(
        len(value.encode()) <= 72 and value != "*" and not value.startswith(":")
        and not any(char.isspace() for char in value),
        "Ergo passwords must fit 72 bytes and avoid whitespace, a leading colon and the value '*'.",
    )


def irc_password(value, irc, label):
    """A service account's IRC password: Ergo's rules for local IRC, any short string for a remote server."""
    if irc["mode"] == "local":
        ergo_password(value)
    else:
        remote_irc_password(value, label)


def irc_account_list(value, label):
    """Up to 50 IRC accounts, each called label, kept as given. IRC compares accounts without case, so two that
    differ only in case are one account twice."""
    require(isinstance(value, list) and len(value) <= 50, f"List up to 50 {label}s.")
    for name in value:
        irc_account_name(name, label)
    require(len({name.lower() for name in value}) == len(value), f"{label[0].upper()}{label[1:]}s must be unique.")
    return value


def reserved_irc_accounts(irc, agents, others=()):
    """The IRC accounts the fleet itself signs in as, in lower case: its officers, the local IRC operator and the
    given service accounts."""
    reserved = {*(person["account"] for person in agents), *others}
    if irc["mode"] == "local":
        reserved.add(irc["compose"]["operator"])
    return {account.lower() for account in reserved}


def claimed_irc_accounts(irc, members, medical=None):
    """Every IRC account a fleet's roles claim, in lower case: its allowed people, its officers, the medical ship's
    account and, on local IRC, the IRC operator. The Chief Engineer's own is not among them."""
    claimed = {*irc["allowedAccounts"], *(person["account"] for person in members)}
    if medical:
        claimed.add(medical["account"])
    if irc["mode"] == "local":
        claimed.add(irc["compose"]["operator"])
    return {account.lower() for account in claimed}


def installed_irc_claims(installed):
    """The accounts the installed fleet.json's roles hold on its local IRC server (claimed_irc_accounts), read as the
    installer wrote it: none when no fleet is installed (installed None) or it runs remote IRC. A shape the installer
    never wrote is refused."""
    if installed is None:
        return set()
    try:
        irc = installed["irc"]
        mode = pattern(irc["mode"], r"local|remote", "installed IRC mode")
        if mode == "remote":
            return set()
        allowed = irc["allowedAccounts"]
        require(isinstance(allowed, list) and 0 < len(allowed) <= MAX_ALLOWED_IRC_ACCOUNTS,
                f"Expected 1 to {MAX_ALLOWED_IRC_ACCOUNTS} allowed IRC accounts.")
        for account in allowed:
            irc_account_name(account, "installed allowed IRC account")
        pattern(irc["compose"]["operator"], ERGO_ACCOUNT, "installed IRC operator account")
        naming = pattern(installed.get("officerNames", "prefixed"), r"plain|prefixed", "installed officerNames")
        captains = installed["captains"]
        require(isinstance(captains, list), "Expected a list of installed captains.")
        members = [{"account": irc_account_name(officer_irc_account(person, naming), "installed officer IRC account")}
                   for person in [installed["rearAdmiral"], *captains]]
        medical = mapping(installed.get("medical", {}), "installed medical")
        medical = medical if boolean(medical.get("enabled", False)) else None
        if medical:
            pattern(medical["account"], ERGO_ACCOUNT, "installed medical IRC account")
        return claimed_irc_accounts(irc, members, medical)
    except (AttributeError, KeyError, TypeError, Invalid):
        raise Invalid("The installed fleet.json does not say which local IRC accounts its roles hold.") from None


def provisioned_local_accounts(previous):
    """The add-only record, in the protected cache, of every local IRC account a render has seeded (lower case)."""
    names = previous.get("provisionedLocalAccounts", [])
    message = "Invalid provisioned local IRC accounts in the credential cache."
    require(isinstance(names, list), message)
    for name in names:
        require(irc_account_name(name, "provisioned local IRC account", message) == name.lower(), message)
    return set(names)


def dedicated_irc_account(value, role, expression, irc, agents, medical=None):
    """A service account's IRC account, which no role of the fleet claims (claimed_irc_accounts)."""
    name = pattern(value, expression, f"{role} IRC account")
    require(name not in claimed_irc_accounts(irc, agents, medical), f"Use a dedicated {role} IRC account.")
    return name


def stargate_fetch_hint(repo):
    return (OUTBOUND_HELP if is_public_stargate(repo) else
            "Check the VM's Git access and that the commit is available in that repository.")


stargate_repo = fleet_sections.stargate_repo


def stargate_source(value, default_ref, label, *, ref_label="stargate.ref"):
    repo = stargate_repo(value.get("repo", STARGATE_REPO), label)
    ref = value.get("ref")
    if ref is None:
        require(is_public_stargate(repo), f"Stargate repository {repo} requires {ref_label}.")
        ref = default_ref
    return {"repo": repo, "ref": pattern(ref, r"[0-9a-f]{40}", f"{ref_label} (Stargate source full commit SHA)")}


def member(value):
    require(not isinstance(value, dict) or "crewGitHubApps" not in value,
            "Remove crewGitHubApps: crew run as their captain and commit and push with the captain's githubApp.")
    value = fields(value, "fleet member", "id name account channel git githubApp harness crew crewNames crewIds crewScheduling humanControlled serviceTokenClientId sessionRoot slack memory", ["id", "name"])
    fleet_member_id(value["id"], "member ID")
    require(not value["id"].startswith("fleet-"), "Member IDs cannot start with fleet-.")
    require(value["id"] != SENTRY_TOKEN[0], "The medical member ID is reserved for integration credentials.")
    require(value["id"] not in {"all", "captain"}, "The member IDs all and captain are reserved for crew messaging.")
    string(value["name"], "member name")
    # An officer's IRC account: its ID in a fleet with plain names, where it may be left out (validate()).
    if "account" in value:
        irc_account_name(value["account"], "SASL account", message=(
            f"Invalid SASL account for member {value['id']}: start with a letter and use at most "
            f"{standard_channels.MAX_ACCOUNT} letters, digits, hyphens or underscores, the IRC limit for accounts and "
            "nicks."))
    # A member's channel, if given, must be its standard channel; validate() checks it against the roster.
    if "git" in value:
        git = fields(value["git"], "git", "email signingKey")
        if "email" in git:
            pattern(git["email"], r"[^\s@]+@[^\s@]+", "Git email")
        if "signingKey" in git:
            path = string(git["signingKey"], "SSH signing key path", 1024)
            require(Path(path).is_absolute() and path.endswith(".pub"), "Git signingKey must name an absolute SSH public key file.")
    if "githubApp" in value:
        github_app(value["githubApp"])
    if "serviceTokenClientId" in value:
        # The member's account subject at the API's identity provider, for its API agent record.
        string(value["serviceTokenClientId"], f"Member {value['id']}'s serviceTokenClientId", 200)
    if "sessionRoot" in value:
        # Where a captain's sessions start: its workspace (the default) or its first repository's checkout.
        pattern(value["sessionRoot"], "|".join(ROOT_MODES), f"sessionRoot for {value['id']} (workspace or repository)")
    if "slack" in value:
        officer_slack(value["slack"], value["id"])
    return value


def memory_config(parse, *args):
    """fleet.json's memory settings (lib/memory.py), refused as invalid configuration."""
    try:
        return parse(*args)
    except memory.Refused as error:
        raise Invalid(str(error)) from None


def github_app(value):
    keys = "appId installationId clientId botLogin botId"
    app = fields(value, "githubApp", keys + " contents", keys.split())
    for key in ("appId", "installationId", "botId"):
        require(type(app[key]) is int and app[key] > 0, f"GitHub {key} must be a positive integer.")
    pattern(app["clientId"], r"[a-zA-Z0-9_.-]{1,64}", "GitHub App client ID")
    pattern(app["botLogin"], r"[a-zA-Z0-9][a-zA-Z0-9-]{0,99}\[bot\]", "GitHub App bot login")
    if "contents" in app:
        pattern(app["contents"], r"read|write", "GitHub App Contents access")
    return app


# Slack Socket Mode tokens, as files in an officer's secrets directory and the prefix each must have. They never
# go in fleet.json; the gateway reads them from its private environment, under the names slack_env() gives.
SLACK_TOKEN_FILES = {"slack-app-token": "xapp", "slack-bot-token": "xoxb"}


def slack_participants(value, label, operators):
    settings = fields(value, label, "users channels backend issueIntake modelProxyUser", ["users", "channels", "backend"])
    for key, expression in (("users", r"[UW][A-Z0-9]+"), ("channels", r"[CG][A-Z0-9]+")):
        entries = settings[key]
        require(isinstance(entries, list) and entries, f"{label}.{key} must list explicit Slack IDs.")
        for entry in entries:
            pattern(entry, expression, f"{label}.{key} entry")
        require(len(set(entries)) == len(entries), f"{label}.{key} lists an ID twice.")
    require(not set(settings["users"]) & set(operators), f"{label} and operator users must be disjoint.")
    backend = fields(settings["backend"], f"{label}.backend", "url directory agent model", ["url", "directory"])
    url(backend["url"], f"{label}.backend.url", loopback_http=True, paths=("", "/"))
    absolute_file(backend["directory"], f"{label}.backend.directory", check=False)
    if "agent" in backend:
        string(backend["agent"], f"{label}.backend.agent")
    if "model" in backend:
        model = fields(backend["model"], f"{label}.backend.model", "providerID id", ["providerID", "id"])
        string(model["providerID"], f"{label}.backend.model.providerID")
        string(model["id"], f"{label}.backend.model.id")
    if "issueIntake" in settings:
        boolean(settings["issueIntake"])
    if "modelProxyUser" in settings:
        pattern(settings["modelProxyUser"], LINUX_USER, f"{label}.modelProxyUser")
        require(slack_loopback_port(backend["url"]) is not None, f"{label}.modelProxyUser needs a loopback engine.")


def officer_slack(value, agent_id):
    """An officer's own Slack bot: its app, and explicit lists of who may address it and where."""
    label = f"Member {agent_id}'s slack"
    slack = fields(value, label, "appId users channels mentionOnly participants decisionRelay", ["appId", "users", "channels"])
    pattern(slack["appId"], r"A[A-Z0-9]+", f"{label}.appId: expected a Slack app ID (A...)")
    for key, expression, kind in (("users", r"[UW][A-Z0-9]+", "member IDs (U... or W...)"),
                                  ("channels", r"[CGD][A-Z0-9]+", "conversation IDs (C..., G... or D...)")):
        entries = slack[key]
        # Nobody may address the bot by default: Stargate's * is refused, as for stakeholders.slack.
        require(isinstance(entries, list) and entries,
                f"{label}.{key} must list explicit Slack {kind}; nobody may address the bot by default.")
        for entry in entries:
            pattern(entry, expression, f"{label}.{key} entry: use explicit Slack {kind}, not *")
        require(len(set(entries)) == len(entries), f"{label}.{key} lists an ID twice.")
    if "mentionOnly" in slack:
        require(type(slack["mentionOnly"]) is bool, f"{label}.mentionOnly must be true or false.")
    if "participants" in slack:
        slack_participants(slack["participants"], f"{label}.participants", slack["users"])
    if "decisionRelay" in slack:
        relay = fields(slack["decisionRelay"], f"{label}.decisionRelay", "url linkBase", ["url"])
        url(relay["url"], f"{label}.decisionRelay.url", paths=("", "/"))
        if "linkBase" in relay:
            url(relay["linkBase"], f"{label}.decisionRelay.linkBase")
    return slack


def slack_env(agent_id):
    """The gateway environment variables that hold an officer's Slack app-level and bot tokens."""
    suffix = agent_id.upper().replace("-", "_")
    return f"SLACK_APP_TOKEN_{suffix}", f"SLACK_BOT_TOKEN_{suffix}"


def slack_bot_id(agent_id):
    """The officer's Stargate bot ID. Member IDs never start with fleet-, so it cannot meet an IRC registration's."""
    return f"fleet-slack-{agent_id}"


def officer_title(person):
    return f"{'Rear admiral' if person.get('role') == 'rear_admiral' else 'Captain'} {person['id']}"


def check_officer_slack(agents, stakeholder):
    """Officers' own Slack bots: each a distinct Slack app, on an OpenCode officer.

    The rear admiral's own bot replaces stakeholders.slack, which reads the same token files.
    """
    apps = [stakeholder["appId"]] if stakeholder else []
    for person in agents:
        if "slack" not in person:
            continue
        require(person["harness"]["type"] == "opencode",
                f"{officer_title(person)} uses claude-sdk and cannot have its own Slack bot: Stargate's Claude "
                "backend has no root session for Slack and IRC to share, and its gateway runs as the officer, whose "
                "model could read the Slack tokens. Remove its slack, or use the opencode harness.")
        require(not (person["role"] == "rear_admiral" and stakeholder),
                "Give the rear admiral one Slack bot: rearAdmiral.slack shares its root session with IRC, and "
                "stakeholders.slack keeps sessions of its own. Both read the same token files; remove one.")
        apps.append(person["slack"]["appId"])
    require(len(set(apps)) == len(apps), "Each Slack bot needs its own Slack app: an appId appears twice.")
    require(sum("decisionRelay" in person.get("slack", {}) for person in agents) <= 1,
            "The shared gateway supports one Slack decision relay configuration.")


def slack_members(cfg):
    """The officers whose secrets directories hold Slack tokens: each with its own bot, and the rear admiral for
    stakeholders.slack."""
    return [person["id"] for person in cfg["members"]
            if "slack" in person or person["role"] == "rear_admiral" and cfg["integrations"]["slack"]]


def slack_app_id(cfg, agent_id):
    """The Slack app whose tokens an officer's secrets directory holds: its own bot's, else stakeholders.slack's."""
    person = next(person for person in cfg["members"] if person["id"] == agent_id)
    return (person.get("slack") or cfg["integrations"]["slack"])["appId"]


def slack_owner(cfg, agent_id):
    return "the rear admiral's" if agent_id == cfg["members"][0]["id"] else f"captain {agent_id}'s"


def officer_slack_bot(person, registration, tokens):
    """The officer's Stargate Slack bot and the environment it reads, or (None, {}) without one.

    The bot takes the backend of the officer's IRC registration, its pinned sessionID included: Stargate lets one
    Slack bot and one IRC registration pin the same OpenCode root, so a request on either reaches that session.
    Each still delivers only the replies to its own requests.
    """
    slack = person.get("slack")
    if not slack:
        return None, {}
    require(tokens and SLACK_TOKEN_FILES.keys() <= tokens.keys() and tokens.get("appId", slack["appId"]) == slack["appId"],
            f"Supply slack-app-token and slack-bot-token for Slack app {slack['appId']} in {person['id']}'s secrets "
            "directory.")
    app_env, bot_env = slack_env(person["id"])
    bot = {
        "id": slack_bot_id(person["id"]), "displayName": person["name"], "backend": dict(registration["backend"]),
        "slack": {"appId": slack["appId"], "appTokenEnv": app_env, "botTokenEnv": bot_env},
        "access": {"users": slack["users"], "channels": slack["channels"],
                   "mentionOnly": slack.get("mentionOnly", True)},
    }
    environment = {app_env: tokens["slack-app-token"], bot_env: tokens["slack-bot-token"]}
    if participants := slack.get("participants"):
        backend = participants["backend"]
        operator_url = registration["backend"].get("url", "")
        participant_port = slack_loopback_port(backend["url"])
        require(slack_origin(backend["url"]) != slack_origin(operator_url)
                and (participant_port is None or participant_port != slack_loopback_port(operator_url)),
                "Slack participants need a separate OpenCode engine.")
        env = f"SLACK_PARTICIPANT_AUTH_{person['id'].upper().replace('-', '_')}"
        environment[env] = participant_secret(tokens, "slack-participant-authorization", backend["url"])
        settings = {key: value for key, value in participants.items() if key != "modelProxyUser"}
        bot["participants"] = {**settings, "backend": {**backend, "headersEnv": {"authorization": env}}}
    if relay := slack.get("decisionRelay"):
        environment["STARGATE_SLACK_DECISION_API"] = relay["url"]
        environment["STARGATE_SLACK_DECISION_RELAY_TOKEN"] = participant_secret(
            tokens, "slack-decision-relay-token", relay["url"])
        if "linkBase" in relay:
            environment["STARGATE_SLACK_DECISION_LINK_BASE"] = relay["linkBase"]
    return bot, environment


def slack_origin(value):
    parts = urlsplit(value)
    return f"{parts.scheme}://{parts.hostname}:{parts.port or (443 if parts.scheme == 'https' else 80)}"


def slack_loopback_port(value):
    parts = urlsplit(value)
    if parts.hostname in LOOPBACK_HOSTS:
        return parts.port or (443 if parts.scheme == "https" else 80)
    return None


def participant_secret(tokens, name, endpoint):
    credential = tokens.get(name)
    require(isinstance(credential, dict) and credential.get("origin") == slack_origin(endpoint) and credential.get("value"),
            f"Supply {name} in the officer's secrets directory for the configured endpoint.")
    return credential["value"]


def slack_participant_secrets(cfg, agent):
    slack = next(person for person in cfg["members"] if person["id"] == agent).get("slack", {})
    endpoints = {}
    if participants := slack.get("participants"):
        endpoints["slack-participant-authorization"] = (participants["backend"]["url"], r"(?:Basic|Bearer) [A-Za-z0-9._~+/-]{1,2048}={0,2}")
    if relay := slack.get("decisionRelay"):
        endpoints["slack-decision-relay-token"] = (relay["url"], r"[A-Za-z0-9._~+/-]{32,512}={0,2}")
    return endpoints


def slack_plan(cfg):
    """What --dry-run says about officers' own Slack bots, one line each."""
    lines = []
    for person in cfg["members"]:
        if not (slack := person.get("slack")):
            continue
        app_env, bot_env = slack_env(person["id"])
        if person["role"] == "rear_admiral" or person["crew"]:
            session = "shares its pinned root session with its IRC registration"
        else:
            session = ("has no pinned root without crew, so Slack threads and IRC conversations keep separate "
                       "sessions")
        lines.append(
            f"Slack: {officer_title(person)} answers as Slack app {slack['appId']} ({slack_bot_id(person['id'])}), "
            f"to users {', '.join(slack['users'])} in {', '.join(slack['channels'])}"
            f"{', when mentioned' if slack.get('mentionOnly', True) else ''}; it {session}. Its tokens come from "
            f"{person['id']}/slack-app-token and slack-bot-token in the secrets directory, as {app_env} and {bot_env}.")
    return lines


def rear_root(cfg):
    """Whether the rear admiral has a pinned root: agent dispatch needs one, and its own Slack bot shares it."""
    return bool(issue_dispatch_enabled(cfg) or "slack" in cfg["members"][0])


def listener(value, label, default_port, allow_bind=False):
    value = fields(value, label, "port bind" if allow_bind else "port")
    return {"port": port(value.get("port", default_port), f"{label}.port"), "bind": ip(value.get("bind", LOOPBACK))}


def require_api_skill(api):
    """Officers who sign their requests or name themselves at an agent listener (in fleet_sections.api_config's
    parsed api section) get the Subspace API skill: refuse the configuration now, naming the file, if it is
    missing."""
    if api and (api.get("enrolment") or "agentMcpUrl" in api):
        require(roles.api_skill_path() is not None, API_SKILL_MISSING)


def dispatch_seconds(value, label, low, high):
    require(type(value) is int and low <= value <= high, f"{label} must be a whole number of seconds from {low} to {high}.")
    return value


def agent_dispatch_config(value, api, agents):
    """Stargate's agent dispatch on the rear admiral's gateway, or None while it is off (the default).

    Timings default to Stargate's own and use its ranges, so the generated block always passes its check.
    """
    value = fields(value, "agentDispatch", "enabled decisionOutcomeDms pollIntervalSeconds answerTimeoutSeconds retryLadderSeconds "
                   "assignmentRequests assignmentReminderSeconds readyOffers readyOfferParentId fleet "
                   "commentReplyWake morningSummary")
    settings = {
        "enabled": boolean(value.get("enabled", False)),
        "decisionOutcomeDms": boolean(value.get("decisionOutcomeDms", False)),
        "pollIntervalSeconds": dispatch_seconds(value.get("pollIntervalSeconds", DISPATCH_DEFAULTS["pollIntervalSeconds"]),
                                                "agentDispatch.pollIntervalSeconds", 30, 3600),
        "answerTimeoutSeconds": dispatch_seconds(value.get("answerTimeoutSeconds", DISPATCH_DEFAULTS["answerTimeoutSeconds"]),
                                                 "agentDispatch.answerTimeoutSeconds", 60, 3600),
    }
    ladder = value.get("retryLadderSeconds", DISPATCH_DEFAULTS["retryLadderSeconds"])
    require(isinstance(ladder, list) and len(ladder) <= 10,
            "agentDispatch.retryLadderSeconds must be an array of at most 10 waits ([] means a single round).")
    settings["assignmentRequests"] = boolean(value.get("assignmentRequests", True))
    settings["commentReplyWake"] = boolean(value.get("commentReplyWake", False)) and settings["enabled"]
    settings["readyOffers"] = boolean(value.get("readyOffers", True))
    if "readyOfferParentId" in value:
        settings["readyOfferParentId"] = pattern(value["readyOfferParentId"], UUID, "Ready offer tracker UUID").lower()
    if "fleet" in value:
        require(api and api.get("enrolment"), "Dispatch fleet overrides require signed officer access (api.enrolment).")
        settings["fleet"] = pattern(value["fleet"], r"[A-Za-z0-9][A-Za-z0-9-]{0,63}", "Dispatch fleet slug or UUID")
    settings["assignmentReminderSeconds"] = dispatch_seconds(value.get("assignmentReminderSeconds", 86400),
                                                             "agentDispatch.assignmentReminderSeconds", 3600, 604800)
    settings["retryLadderSeconds"] = [dispatch_seconds(wait, "Each agentDispatch.retryLadderSeconds entry", 60, 604800)
                                      for wait in ladder]
    summary = value.get("morningSummary", False)
    if summary is not False:
        summary = fields(summary, "agentDispatch.morningSummary", "scope timezone", ["scope", "timezone"])
        require(summary["scope"] == "initiative", "The fleet installer supports initiative morning summaries.")
        require(api and api.get("enrolment"), "Initiative morning summaries require signed officer access (api.enrolment).")
        timezone = string(summary["timezone"], "initiative morning summary time zone")
        try:
            ZoneInfo(timezone)
        except (ValueError, ZoneInfoNotFoundError):
            raise Invalid("Choose an IANA time zone for the initiative morning summary.") from None
        settings["morningSummary"] = {"scope": "initiative", "timezone": timezone}
    if not dispatch_enabled(settings):
        return None
    if summary is False and "morningSummary" in value:
        settings["morningSummary"] = False
    option = "agentDispatch.enabled"
    if not settings["enabled"]:
        option = "agentDispatch.decisionOutcomeDms" if settings["decisionOutcomeDms"] else "agentDispatch.morningSummary"
    require(api is not None, f"Dispatch is on but the fleet has no Subspace API registration. Set api.url or switch {option} off.")
    if settings["decisionOutcomeDms"]:
        require(api.get("enrolment"), "Decision outcome DMs require signed officer access (api.enrolment). "
                "Set it up, or switch agentDispatch.decisionOutcomeDms off.")
    rear, captains = agents[0], agents[1:]
    require(captains, f"Dispatch is on but the fleet has no captains. Add a captain or switch {option} off.")
    require(rear["harness"]["type"] == "opencode",
            f"The rear admiral uses claude-sdk. Select OpenCode for its shared gateway, or switch {option} off.")
    # Stargate's answer tool needs a captain with a pinned OpenCode root, which only crew-hosting captains have.
    require(not settings["enabled"] or any(person["crew"] for person in captains),
            "Agent dispatch is on, but no captain can answer an offer: Stargate's fleet_answer_offer tool needs a captain "
            "with a pinned OpenCode session, and only captains with crew (an OpenCode harness, crew counts above 0 and "
            "at least one repository) have one. Give a captain crew or switch agentDispatch.enabled off.")
    return settings


def incident_monitoring_config(value, api, dispatch, rear_harness="opencode"):
    require(isinstance(value, list) and len(value) <= 20, "incidentMonitoring must be an array of up to 20 watches.")
    require(not value or rear_harness == "opencode",
            "Incident monitoring needs an OpenCode rear admiral so agent tools cannot read monitoring credentials.")
    watches = []
    ids = set()
    for watch in value:
        watch = fields(watch, "incident monitoring watch", "id mode service environment source pollIntervalSeconds subspace",
                       ["id", "service", "environment", "source"])
        watch_id = pattern(watch["id"], r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", "incident monitoring watch ID")
        require(watch_id not in ids, "Incident monitoring watch IDs must be unique.")
        ids.add(watch_id)
        mode = watch.get("mode", "file-only")
        require(mode in ("observe", "file-only", "dispatch"), "Incident monitoring mode must be observe, file-only or dispatch.")
        require(isinstance(watch["source"], dict)
                and watch["source"].get("type") in ("sentry", "application-insights", "supabase", "datadog", "module"),
                "Choose Sentry, Application Insights, Supabase, Datadog or a trusted monitoring module.")
        if mode == "observe":
            require("subspace" not in watch, "Observe mode does not need a Subspace destination.")
        else:
            require(api and api.get("enrolment"), "Filing incidents requires signed officer access (api.enrolment).")
            destination = fields(watch.get("subspace"), "incident monitoring destination",
                                 "projectId tracker", ["projectId", "tracker"])
            project_id = pattern(destination["projectId"], UUID, "monitoring project UUID").lower()
            pattern(destination["tracker"], r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", "monitoring tracker reference")
            watch = {**watch, "subspace": {**destination, "projectId": project_id}}
        if mode == "dispatch":
            require(dispatch and dispatch["enabled"] and dispatch.get("readyOffers", True),
                    "Incident dispatch requires agent dispatch with Ready for agents offers.")
        watches.append({**watch, "mode": mode})
    return watches


def incident_monitoring_environment(watches, values):
    require(isinstance(values, dict), "incidentMonitoringEnv must be a map of environment variables to credentials.")
    for name, value in values.items():
        pattern(name, r"STARGATE_MONITOR_[A-Z0-9_]{1,64}", "monitoring environment variable")
        require(isinstance(value, str) and 0 < len(value) <= 16384 and not re.search(r"[\r\n\x00]", value),
                "Each monitoring credential must hold one nonempty line.")
    for watch in watches:
        source = watch["source"]
        if source["type"] == "module":
            continue
        field = "clientSecretEnv" if source["type"] == "application-insights" else "tokenEnv"
        name = source.get(field)
        require(isinstance(name, str) and name in values,
                "A provider credential reference is missing from incidentMonitoringEnv.")
    return values if watches else {}


def registered_fleet(cfg):
    api = cfg.get("api") or {}
    status = api.get("channelStatus") or {}
    return (cfg.get("agentDispatch") or {}).get("fleet", api.get("channelStatusFleet", status.get("fleet", cfg["slug"])))


def bind_channel_status(api, dispatch, slug):
    status = api.get("channelStatus")
    # An unbound status worker uses the signed officer's assignment.
    fleet = dispatch.get("fleet") or (None if api.get("channelStatusAssignedFleet") else slug)
    if status and fleet:
        status.setdefault("fleet", fleet.lower() if re.fullmatch(UUID, fleet) else fleet)
    return status


def incident_monitoring_settings(cfg):
    watches = cfg.get("incidentMonitoring", [])
    if not watches:
        return []
    rear = cfg["members"][0]["id"]
    fleet = registered_fleet(cfg)
    return [
        {**watch, "subspace": {**watch["subspace"], "fleet": fleet, "api": {"socketPath": str(agent_socket(rear))}}}
        if watch["mode"] != "observe" else watch
        for watch in watches
    ]


def issue_dispatch_enabled(cfg):
    return bool(cfg["agentDispatch"] and cfg["agentDispatch"]["enabled"])


def fleet_ipc_policy(rules, label):
    """Stargate's fleet IPC check (src/fleet/permissions.ts): rules that could match a fleet tool must be
    exact, '*' or a literal prefix followed by '*', and allow or deny, never ask."""
    literal = r"[A-Za-z0-9_./:@%#=-]+"

    def supported(value):
        return value == "*" or re.fullmatch(literal, value) or (value.endswith("*") and re.fullmatch(literal, value[:-1]))

    for rule in rules:
        action = rule["action"]
        if supported(action):
            prefix = action[:-1] if action.endswith("*") else None
            if not any(name == action or (prefix is not None and name.startswith(prefix)) for name in FLEET_ACTIONS):
                continue
        require(supported(action) and supported(rule["resource"]) and rule["effect"] in ("allow", "deny"),
                f"{label}: agent dispatch gives this captain Stargate's fleet tools, which accept only explicit allow or "
                f"deny rules with exact, '*' or prefix-'*' patterns for fleet actions. Change the rule for {action!r} "
                "(an ask, or a pattern with other wildcards, cannot authorise a fleet tool).")


def model_family(model):
    """The family whose provider serves a model ID: claude-* through claude-proxy, any other through openai-proxy."""
    return "claude" if model.startswith("claude-") else "codex"


def claude_efforts(model):
    """The efforts OpenCode 2.3.2 gives a Claude model through anthropic-compatible (Variant.resolve): Claude
    4.6 has no xhigh, and Claude 3.7 and 4.0 to 4.5 (but Opus 4.5) think on a token budget, as high and max."""
    # Versions are one or two digits, so a date such as claude-opus-4-20250514's is not read as a version, and
    # the version-first spelling (claude-3-7-sonnet-20250219) is tried first.
    found = re.search(r"claude-(\d{1,2})(?:[.-](\d{1,2}))?-(opus|sonnet|haiku|fable|mythos)(?![a-z])", model, re.I)
    if found:
        family, major, minor = found.group(3), found.group(1), found.group(2)
    else:
        found = re.search(r"(?:claude-)?(opus|sonnet|haiku|fable|mythos)-(\d{1,2})(?:[.-](\d{1,2}))?(?!\d)", model, re.I)
        if not found:
            return EFFORTS["opencode", "claude"]
        family, major, minor = found.group(1), found.group(2), found.group(3)
    major, minor = int(major), int(minor or 0)
    if (major, minor) == (3, 7) or major == 4 and minor < 6 and (family.lower(), minor) != ("opus", 5):
        return ("high", "max")
    if (major, minor) == (4, 6):
        return ("low", "medium", "high", "max")
    return EFFORTS["opencode", "claude"]


def permission_rules(rules, label):
    """An ordered list of OpenCode permission rules, each with action, resource and effect."""
    require(isinstance(rules, list), f"{label} must be an array of OpenCode permission rules.")
    for rule in rules:
        fields(rule, "permission", "action resource effect", ["action", "resource", "effect"])
        pattern(rule["effect"], r"allow|deny|ask", "permission effect")
        string(rule["action"], "permission action")
        string(rule["resource"], "permission resource", 1024)
    return rules


# model_choice's refusals, by problem, for an officer's harness and for a provider/model[#effort] reference such as
# the Engineer's model. Each is formatted with backend, family, model, effort, label, provider (PROVIDERS[family]),
# offered and, for "family", fits and fits_provider.
# Officer harnesses specify the family, model ID and effort separately; some backends offer no effort.
HARNESS_HINTS = {
    "id": "CLIProxyAPI model ID",
    "family": ("Harness model {model} does not belong to the {family} family: Claude models (claude-*) go through "
               "the claude family and any other through codex. Set harness family to {fits}, or leave it out."),
    "variant": ("Harness model {model} names an OpenCode variant: give the model ID alone and the reasoning effort "
                "as harness effort."),
    "effort": ("Reasoning effort {effort!r} is not available for {model} with the {backend} harness, which offers "
               "{offered}."),
    "no-effort": "The {backend} harness cannot set a reasoning effort for the {family} family. Remove harness effort.",
}
# The Engineer's provider/model selector is OpenCode-only; both supported providers offer efforts.
# parse_model_ref splits the effort off at #, so the variant refusal cannot occur here.
PROVIDER_HINTS = {
    "id": "{label} ID",
    "family": (f"The {{label}} {{provider}}/{{model}} names the wrong provider: Claude models (claude-*) go through "
               f"{PROVIDERS['claude']} and any other through {PROVIDERS['codex']}. Use {{fits_provider}}/{{model}}."),
    "effort": ("Reasoning effort {effort!r} is not available for the {label} {provider}/{model}, which offers "
               "{offered}."),
}


def model_choice(backend, family, model, effort, hints=HARNESS_HINTS, label=None):
    """A family, model and reasoning effort that go together on this harness backend. hints words each refusal."""
    family = pattern(family, r"claude|codex", "model family")

    def why(problem, **facts):
        return hints[problem].format(backend=backend, family=family, model=model, effort=effort, label=label,
                                     provider=PROVIDERS[family], **facts)

    model = pattern(model, MODEL if backend == "opencode" else r"[a-zA-Z0-9][a-zA-Z0-9._:\[\]-]{0,127}", why("id"))
    if model_family(model) != family:
        raise Invalid(why("family", fits=model_family(model), fits_provider=PROVIDERS[model_family(model)]))
    if "#" in model:
        raise Invalid(why("variant"))
    if effort is not None:
        offered = EFFORTS.get((backend, family), ())
        if backend == "opencode" and family == "claude":
            offered = claude_efforts(model)
        elif backend == "opencode" and model in CODEX_XHIGH_MODELS:
            offered = (*offered, "xhigh")
        if effort not in offered:
            raise Invalid(why("effort" if offered else "no-effort", offered=", ".join(offered)))
    return family, model, effort


def harness_config(value, inherited):
    value = fields(value, "harness", "type model family effort permissions extraPermissions allowedTools")
    backend = pattern(value.get("type", inherited["type"]), r"opencode|claude-sdk", "harness type (opencode or claude-sdk)")
    if "model" in value and "family" not in value and isinstance(value["model"], str):
        # A model named without its family goes where its ID says, as subspace-setup writes it: claude-* through
        # the Claude family and any other through Codex, whatever the default family is.
        value = {**value, "family": model_family(value["model"])}
    family = pattern(value.get("family", inherited["family"]), r"claude|codex", "model family")
    model = value.get("model", inherited["model"] if family == inherited["family"] else FAMILIES[family])
    # An effort belongs to its model: a harness that names another model has the provider's default effort
    # unless it names one too.
    same = (family, model) == (inherited["family"], inherited["model"])
    family, model, effort = model_choice(backend, family, model,
                                         value.get("effort", inherited.get("effort") if same else None))
    tools = value.get("allowedTools", inherited.get("allowedTools", []))
    require(isinstance(tools, list), "Claude allowedTools must be an array.")
    for tool in tools:
        pattern(tool, r"Agent|Bash|Edit|Glob|Grep|LSP|NotebookEdit|Read|TodoWrite|WebFetch|WebSearch|Write", "Claude built-in tool")
    require(len(set(tools)) == len(tools), "Claude tools must be unique.")
    if backend == "claude-sdk":
        require(family == "claude" and not {"permissions", "extraPermissions"} & value.keys(),
                "Claude Agent SDK requires the Claude family and uses allowedTools.")
    else:
        require("allowedTools" not in value, "OpenCode uses permissions.")
    permissions = value.get("permissions", inherited["permissions"])
    require("permissions" not in value or isinstance(permissions, list) and permissions, "Specify a non-empty list of OpenCode permissions.")
    permission_rules(permissions or [], "harness.permissions")
    # Rules that extend the policy rather than replace it: the fleet's, then the role's, then the officer's own.
    extra = [*inherited.get("extraPermissions", []),
             *permission_rules(value.get("extraPermissions", []), "harness.extraPermissions")]
    return {"type": backend, "family": family, "model": model, "effort": effort, "permissions": permissions,
            "extraPermissions": extra, "allowedTools": tools}


def crew_config(value, inherited):
    """Crew counts and models per family. Crew run in their captain's OpenCode server."""
    value = fields(value, "crew", "claude codex")
    teams = {}
    for family in FAMILIES:
        team = value.get(family, {})
        require(isinstance(team, dict), f"{family} crew must be an object.")
        require("type" not in team, "Crew have no harness type: they run inside their captain's OpenCode server "
                "through Stargate's crew plugin, so claude-sdk crew are not supported. Remove crew type.")
        require(not {"permissions", "allowedTools"} & team.keys(), "Crew tool access comes from Stargate's crew "
                "coding profile. Remove crew permissions and allowedTools.")
        team = fields(team, f"{family} crew", "count model")
        count = team.get("count", inherited[family]["count"])
        require(type(count) is int and 0 <= count <= 10, "Crew count per family must be between 0 and 10.")
        model = pattern(team.get("model", inherited[family]["model"]), MODEL, "crew CLIProxyAPI model ID")
        teams[family] = {"count": count, "model": model}
    return teams


def crew_id(name):
    """Stargate derives a crew ID from its display name (agentIDForName)."""
    return re.sub(r"[^a-z0-9_-]+", "-", name.strip().lower()).strip("-")


def crew_slot_label(worker):
    """A crew member's model family and slot, such as 'Claude-family crew slot claude-1': shown beside its
    name (in the Fleet API's role, the captain's roster and the dry run), never as the name."""
    return f"{worker['family'].title()}-family crew slot {worker['slot']}"


def crew_roster(captain, teams, names, slug, ids=None):
    """A captain's crew: one member per slot (claude-1, codex-2, ...), named by crewNames. Stargate's crew
    plugin derives a member's ID from its name, and keeps its state, worktrees and sessions under that ID, so
    a slot without a name of its own is called after its slot ('Claude 1'), as in fleets installed before crew
    names were asked for. ids (crewIds) keeps an installed member's ID when its name changes (rename-officers),
    which needs a Stargate whose crew plugin lets a name differ from its ID (stargate_crew_names_free)."""
    roster = []
    for family, team in teams.items():
        for slot in range(1, team["count"] + 1):
            key = f"{family}-{slot}"
            name = string(names.get(key, f"{family.title()} {slot}"), "crew display name").strip()
            require(re.fullmatch(r"[A-Za-z0-9 _-]+", name) and re.fullmatch(CREW_ID, crew_id(name)),
                    "Crew names use ASCII letters, digits, spaces, hyphens and underscores, and shorten to "
                    "an ID of at most 32 characters.")
            member_id = (ids or {}).get(key) or crew_id(name)
            roster.append({
                "id": member_id, "slot": key, "family": family, "name": name, "named": key in names,
                "model": team["model"],
                # Native OpenCode agent and initial worktree branch, both namespaced by fleet and captain.
                "agent": f"{captain['id']}-crew-{member_id}", "branch": f"crew/{slug}-{captain['id']}-{member_id}",
            })
    ids = [person["id"] for person in roster]
    require(len(set(ids)) == len(ids) and not set(ids) & {captain["id"], "captain", "all"},
            "Crew names must give distinct IDs that differ from the captain's ID, captain and all.")
    # Stargate's team rule, which a kept ID (crewIds) makes reachable: compared without case, a crew member's name
    # is no other member's name or ID, nor the captain's ID, captain or all. Without crewIds each ID is its name's.
    taken = {captain["id"]: f"captain {captain['id']}'s ID", "captain": "the alias captain", "all": "the alias all"}
    for worker in roster:
        taken.setdefault(worker["id"], f"the ID of {worker['name']} ({worker['id']})")
    for worker in roster:
        key = crew_id(worker["name"])
        clash = taken.get(key) if key != worker["id"] else None
        require(clash is None, f"Captain {captain['id']}'s crew member {worker['name']} ({worker['id']}) has the "
                f"same name as {clash}, ignoring case. In a captain's crew a name is no other member's name or ID.")
        taken[key] = f"{worker['name']} ({worker['id']})"
    return roster


def names_plan(cfg):
    """--dry-run: each officer's one name (IRC account, API name, Stargate ID) and its ship channel, and each
    captain's crew by name, with the model family, slot and model beside each."""
    plain = cfg["officerNames"] == "plain"
    lines = ["Officer names (IRC account and nick, Subspace API agent name, Stargate ID): " + (
        "plain, one name each." if plain else
        "fleet-prefixed, as installed; 'subspace-setup rename-officers' gives each officer its plain name "
        "(installer README, 'Officer names').")]
    for person in cfg["members"]:
        role = "Rear admiral" if person["role"] == "rear_admiral" else "Captain"
        api = fleet_records.agent_name(cfg, person)
        same = api == person["account"] == person["id"]
        names = person["account"] if same else (f"IRC {person['account']}, API {api}, Stargate {person['id']}")
        lines.append(f"  {role} {person['name']}: {names}, channel {person['channel']}")
        if person["crew"]:
            # A crew member that keeps its installed ID under a new name (crewIds) shows the ID too.
            lines.append("    crew: " + "; ".join(
                f"{worker['name']} ({worker['family'].title()} {worker['slot'].rpartition('-')[2]}, {worker['model']}"
                + ("" if crew_id(worker["name"]) == worker["id"] else f", ID {worker['id']}") + ")"
                + ("" if worker["named"] else " [slot name]") for worker in person["crew"]))
    return lines


def check_crew_names(agents):
    """Crew names (crewNames) are unique in the fleet, compared without case (as Stargate shortens a name to an ID),
    and none is an officer's ID, account or name: people tell crew apart by name, and the tracker records a crew
    member's work by its name beside its captain (relayedCrew). It is the names that are compared, not the IDs: a
    crew member's ID need only be unique in its captain's crew (crew_roster), and an installed one keeps its ID
    under a new name (crewIds), so every ship may have a claude-1. A slot without a name of its own keeps its slot
    name, 'Claude 1', on every ship, as fleets installed before crew names do."""
    officers = {}
    for person in agents:
        for value in (person["id"], person["account"], person["name"]):
            officers.setdefault(crew_id(value), person["id"])
    seen = {}
    for person in agents:
        for worker in person["crew"]:
            if not worker["named"]:
                continue
            key = crew_id(worker["name"])
            owner = officers.get(key)
            require(owner is None, f"Crew member {worker['name']} of captain {person['id']} has an officer's name "
                    f"({owner}). Crew names are unique in the fleet and differ from the officers' names.")
            other = seen.get(key)
            require(other is None, f"Crew member {worker['name']} of captain {person['id']} has the same name as "
                    f"{other}, ignoring case. Crew names are unique in the fleet: give each crew member its own.")
            seen[key] = f"captain {person['id']}'s {worker['name']}"


def check_new_crew_named(cfg, installed):
    """In a fleet with plain officer names, every crew member of a captain not installed yet has a name of its own
    in crewNames, as subspace-setup asks: a slot name ('Claude 1') repeats on every ship. installed: the installed
    fleet.json, {} on a new VM. A captain installed with repositories keeps its crew as they are, named or not."""
    if cfg["officerNames"] != "plain":
        return
    known = {person.get("id") for person in installed.get("captains") or [] if isinstance(person, dict)} \
        if installed.get("repositories") else set()
    unnamed = [f"{person['id']} {worker['slot']}" for person in cfg["members"][1:] if person["id"] not in known
               for worker in person["crew"] if not worker["named"]]
    require(not unnamed, f"Crew {', '.join(unnamed)} have no name: in a fleet with plain officer names every crew "
            "member of a new captain needs one, in its captain's crewNames by slot, unique in the fleet (installer "
            "README, 'Crew names').")


def repository_config(value):
    require(isinstance(value, list), "repositories must be an array.")
    repos = {}
    for row in value:
        row = fields(row, "repository", "id url private description tracker check", ["id", "url"])
        # IDs are also Stargate crew project keys: lowercase, starting with a letter, never "default".
        name = pattern(row["id"], r"[a-z][a-z0-9_-]{0,39}", "repository ID (start with a lowercase letter)")
        require(name != "default", "The repository ID default is reserved by Stargate's crew plugin.")
        require(name not in repos, "Repository IDs must be unique.")
        address = url(row["url"], "repository Git URL", loopback_http=True)
        require(urlsplit(address).path not in {"", "/"}, "Repository Git URL must include a path.")
        private = boolean(row.get("private", False))
        if private:
            pattern(address, r"https://github\.com/[a-zA-Z0-9_-]+/[a-zA-Z0-9_.-]+", "private GitHub repository HTTPS URL")
        repos[name] = {"url": address, "private": private}
    return repos


def pull_request_repositories(cfg, homes):
    """Stargate's api.pullRequestRepositories: each crew worktree of a GitHub repository, keyed by its path as the
    crew plugin names it, and that repository's owner/repository, so the Fleet API can look up the pull request
    of the worktree's branch."""
    return {str(crew_worktree(homes[person["id"]], worker, repo_id)): name
            for person in cfg["members"][1:] for worker in person["crew"]
            for repo_id, repo in cfg["repositories"].items() if (name := github_repository(repo["url"]))}


def repository_notes(value):
    """Each repository's optional one-line description and tracker note, for its captains' workspace instructions.

    Kept apart from repository_config, whose URL and visibility are fixed once installed; these may change.
    """
    notes = {}
    for row in value:
        note = {}
        for key, maximum in (("description", 200), ("tracker", 300)):
            if key in row:
                note[key] = string(row[key], f"repository {row['id']} {key} (one line)", maximum).strip()
        notes[row["id"]] = note
    return notes


def repository_checks(value):
    """Each repository's optional basic check, a command line its captain's user runs in a crew worktree when the
    installer verifies the toolchains (--verify-toolchains)."""
    return {row["id"]: string(row["check"], f"repository {row['id']} check (one command line)", 300).strip()
            for row in value if "check" in row}


# fleet.json's toolchains and systemPackages (lib/toolchains.py).
toolchain_config = toolchains.toolchain_config


def maintenance_config(value, repositories=(), tools=()):
    options = fields(value, "maintenance", "mirrorCalendar toolsCalendar pruneCalendar logDays worktreeDays mbxMinFreeGiB prekRepositories")
    result = {}
    if "mbxMinFreeGiB" in options:
        minimum = options["mbxMinFreeGiB"]
        require(type(minimum) is int and 1 <= minimum <= 10000 and "mr-boxington" in tools,
                "mbxMinFreeGiB requires 1 to 10000 GiB and mr-boxington in toolchains.")
        result.update(mbxMinFreeGiB=minimum, cacheCalendar="hourly")
    if "prekRepositories" in options:
        repos = options["prekRepositories"]
        require(isinstance(repos, list) and all(isinstance(r, str) and r in repositories for r in repos)
                and (not repos or "prek" in tools or "github:j178/prek" in tools),
                "prekRepositories requires known repository IDs and prek in toolchains.")
        result["prekRepositories"] = list(dict.fromkeys(repos))
    for key, fallback in (("mirrorCalendar", "hourly"), ("toolsCalendar", "weekly"), ("pruneCalendar", "daily")):
        calendar = options.get(key, fallback)
        if calendar is not False:
            result[key] = pattern(calendar, r"[a-zA-Z0-9*~:,./ +_-]{1,100}", f"systemd calendar for {key}")
    for key, default in (("logDays", 14), ("worktreeDays", 30)):
        days = options.get(key, default)
        require(type(days) is int and 1 <= days <= 365, f"{key} must be between 1 and 365.")
        result[key] = days
    return result


def teams_project_chat(value, channels):
    chat = fields(value, "Teams projectChatAccess", "baseUrl signingKeyPath managedIdentity routes headersEnv",
                  ["baseUrl", "signingKeyPath", "managedIdentity", "routes"])
    url(chat["baseUrl"], "Teams project chat URL")
    absolute_file(chat["signingKeyPath"], "Teams projectChatAccess.signingKeyPath", check=False)
    identity = fields(chat["managedIdentity"], "Teams managed identity", "clientId resource", ["clientId", "resource"])
    pattern(identity["clientId"], UUID, "Teams managed identity client ID")
    string(identity["resource"], "Teams managed identity resource", 1024)
    headers = chat.get("headersEnv", {})
    require(isinstance(headers, dict), "Teams headersEnv must be an object.")
    for header, variable in headers.items():
        pattern(header, r"[Xx]-[A-Za-z0-9-]+", "Teams project chat header")
        pattern(variable, r"[A-Za-z_][A-Za-z0-9_]*", "Teams project chat environment variable")
    routes = chat["routes"]
    require(isinstance(routes, list) and routes, "Teams needs an enrolled project chat route.")
    conversations = set()
    route_ids = set()
    for route in routes:
        route = fields(route, "Teams project chat route", "id generation conversation conversationKind conversational handler",
                       ["id", "generation", "conversation"])
        route_id = pattern(route["id"], UUID, "Teams project chat route ID").lower()
        pattern(route["generation"], UUID, "Teams project chat generation")
        conversation = string(route["conversation"], "Teams project chat conversation", 500)
        require(conversation in channels and conversation not in conversations and route_id not in route_ids,
                "Enrolled Teams routes must use distinct configured conversations and route IDs.")
        group_chat = route.get("conversationKind") == "groupChat"
        conversational = route.get("conversational") is True
        agent = route.get("handler") == "agent"
        require(("conversationKind" not in route or group_chat) and ("conversational" not in route or conversational)
                and ("handler" not in route or agent) and (not (conversational or agent) or group_chat)
                and not (conversational and agent), "Teams group chat accepts one conversational handler.")
        conversations.add(conversation)
        route_ids.add(route_id)


def integrations_config(cfg):
    stakeholder = fields(cfg.get("stakeholders", {}), "stakeholders", "slack teams")
    slack = None
    if "slack" in stakeholder:
        slack = fields(stakeholder["slack"], "stakeholders.slack", "appId users channels", ["appId", "users", "channels"])
        pattern(slack["appId"], r"A[A-Z0-9]+", "Slack app ID")
        for key, expression in (("users", r"[UW][A-Z0-9]+"), ("channels", r"[CGD][A-Z0-9]+")):
            require(isinstance(slack[key], list) and slack[key], f"Slack {key} requires an explicit allowlist.")
            for val in slack[key]:
                pattern(val, expression, f"Slack {key} entry")
    teams = None
    if "teams" in stakeholder:
        teams = fields(stakeholder["teams"], "stakeholders.teams",
                       "botClientId tenantId users channels socketGroup attachmentFileHosts projectChatAccess",
                       ["botClientId", "tenantId"])
        for key in ("botClientId", "tenantId"):
            pattern(teams[key], UUID, f"Teams {key}")
        require(isinstance(teams.get("channels", []), list), "Teams channels must be an array.")
        managed_teams = cfg["irc"].get("permissionSource") == "subspace"
        require(managed_teams or "projectChatAccess" not in teams,
                "Signed Teams project chat requires Subspace IRC permissions for this fleet.")
        if managed_teams:
            require("users" not in teams, "Subspace API Teams permissions do not use a local user list.")
            teams_project_chat(teams.get("projectChatAccess"), teams.get("channels", []))
        else:
            require(isinstance(teams.get("users"), list) and teams["users"],
                    "Standalone Teams requires an explicit user allowlist.")
            for user in teams["users"]:
                pattern(user, UUID, "Teams user object ID")
        for name in teams.get("channels", []):
            string(name, "Teams channel ID", 1024)
        if "socketGroup" in teams:
            pattern(teams["socketGroup"], LINUX_USER, "Teams socket group")
        hosts = teams.get("attachmentFileHosts", [])
        require(isinstance(hosts, list) and len(hosts) <= 4, "Teams attachmentFileHosts accepts up to four hosts.")
        for name in hosts:
            pattern(name, r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.sharepoint\.com", "Teams attachment file host")
        require(len(set(hosts)) == len(hosts), "Teams attachmentFileHosts must be unique.")
    usage = fields(cfg.get("usage", {}), "usage", "reportChannel families")
    families = fields(usage.get("families", {}), "usage.families", "claude codex")
    for family, settings in families.items():
        fields(settings, f"{family} quota provider", "")
    if "reportChannel" in usage:
        require(slack is not None or "slack" in cfg["rearAdmiral"], "Usage notices require rear-admiral Slack.")
        pattern(usage["reportChannel"], r"[CG][A-Z0-9]+", "Slack quota report channel")
    return {"slack": slack, "teams": teams,
            "usage": {**usage, "providers": sorted(families or FAMILIES)}}


def engineer_config(value, irc, agents, medical):
    """The Chief Engineer's settings, or None while it is off (the default)."""
    allowed = "enabled account channel checkIntervalSeconds model deploymentRepository requestAccounts requestUsers update decisions"
    value = fields(value, "engineer", allowed)
    if (users := engineer_admission.policy(value)) is None:
        return None
    require("account" in value, "engineer.account is required when the Chief Engineer is on.")
    medical_accounts = [medical["account"]] if medical else []
    account_name = dedicated_irc_account(value["account"], "engineer", IRC_ACCOUNT, irc, agents, medical)
    require(irc["mode"] != "local" or account_name not in ERGO_SERVICE_NAMES,
            "engineer.account cannot use a reserved Ergo service name on local IRC.")
    accounts = irc_account_list(value.get("requestAccounts", []), "engineer request account")
    folded = {name.lower() for name in accounts}
    require(not folded & reserved_irc_accounts(irc, agents, [account_name, *medical_accounts]),
            "engineer.requestAccounts must name people, not fleet officers or service accounts.")
    if irc.get("permissionSource") != "subspace":
        require(folded <= {name.lower() for name in irc["allowedAccounts"]},
                "engineer.requestAccounts must be in irc.allowedAccounts.")
    interval = value.get("checkIntervalSeconds", 300)
    require(type(interval) is int and 60 <= interval <= 86400, "Engineer checkIntervalSeconds must be between 60 and 86400.")
    repository = value.get("deploymentRepository")
    update = engineer_install.update_options(value["update"]) if "update" in value else None
    decisions = engineer_install.decisions_options(value["decisions"]) if "decisions" in value else None
    if update:
        require(not update["loadDecisionsKey"] or decisions is not None, "engineer.update.loadDecisionsKey needs engineer.decisions.")
        if endpoints := update["httpsEndpoints"]:
            expected = {"api.github.com", "github.com"}
            if decisions:
                origin = urlsplit(decisions["baseUrl"])
                require(origin.port in (None, 443), "The Engineer Decisions HTTPS endpoint must use port 443.")
                expected.add(origin.hostname)
            require(set(endpoints) == expected, "Engineer HTTPS endpoints must name GitHub's API and Git hosts and the configured Decisions host.")
        if repository and update["forgeRepositories"]:
            from git_source import remote_key

            require(remote_key(repository) in {f"https://github.com/{repo}" for repo in update["forgeRepositories"]},
                    "engineer.update.forgeRepositories must include the configured deployment repository.")
    room = channel(value.get("channel", irc["starbaseChannel"]), "engineer.channel")
    require(irc["mode"] != "local" or room != irc.get("auditChannel"),
            "engineer.channel cannot be the private Fleet Audit channel.")
    return {"account": account_name,
            "channel": room,
            "checkIntervalSeconds": interval,
            "model": parse_model_ref(value["model"], "engineer model") if "model" in value
            else dict(ENGINEER_DEFAULT_MODEL),
            "requestAccounts": accounts,
            "requestUsers": users,
            **({"update": update} if update is not None else {}),
            **({"decisions": decisions} if decisions is not None else {}),
            "deploymentRepository": None if repository is None else pattern(
                repository, HTTPS_GIT_URL, "engineer deploymentRepository Git URL")}


def medical_config(value, irc, agents):
    allowed = "enabled baseUrl permalinkHost organisation projects environment http5xxTag intervalSeconds channel account target"
    value = fields(value, "medical", allowed)
    if not boolean(value.get("enabled", False)):
        return None
    fields(value, "medical", allowed, ["organisation", "projects", "account"])
    base = url(value.get("baseUrl", "https://sentry.io"), "Sentry base URL", True, ("", "/")).rstrip("/")
    host(urlsplit(base).hostname, "medical.baseUrl host")
    permalink_host = host(value["permalinkHost"], "medical.permalinkHost") if "permalinkHost" in value else None
    slug = r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}"
    organisation = pattern(value["organisation"], slug, "Sentry organisation slug")
    projects = value["projects"]
    require(isinstance(projects, list) and 1 <= len(projects) <= 50, "Specify 1 to 50 Sentry projects.")
    projects = [pattern(project, r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}", "Sentry project slug or ID") for project in projects]
    require(len(set(projects)) == len(projects), "Sentry projects must be unique.")
    tag = None
    if "http5xxTag" in value:
        tag = pattern(value["http5xxTag"], r"[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,31}", "Sentry HTTP status tag")
    interval = value.get("intervalSeconds", 10800)
    require(type(interval) is int and 300 <= interval <= 86400, "Medical intervalSeconds must be between 300 and 86400.")
    account_name = dedicated_irc_account(value["account"], "medical", ERGO_ACCOUNT, irc, agents)
    target = None
    room = irc["starbaseChannel"]
    if "target" in value:
        target = next((person for person in agents if person["id"] == value["target"]), None)
        require(target is not None, "Medical target must be a captain or rear-admiral ID.")
        room = target["channel"]
    room = channel(value.get("channel", room), "medical.channel")
    require(target is None or room == target["channel"], "Use the medical target's own channel.")
    return {"baseUrl": base, "permalinkHost": permalink_host, "organisation": organisation, "projects": projects,
            "environment": string(value["environment"], "Sentry environment", 64) if "environment" in value else "",
            "http5xxTag": tag, "intervalSeconds": interval, "channel": room, "account": account_name, "target": target}


def history_password(irc, private):
    postgres = irc["mode"] == "local" and irc["compose"]["history"]["database"] == "postgresql"
    secret = private.get("ircHistoryPassword")
    if postgres:
        return string(secret, "ircHistoryPassword", 256)
    require(secret is None, "ircHistoryPassword is only for PostgreSQL IRC history.")
    return None


def officer_irc_account(person, naming):
    """An officer's IRC account by the fleet's naming: in a fleet with plain names its ID, which an account it names
    must equal; else the account its fleet.json gives."""
    if naming != "plain":
        require("account" in person, f"Officer {person['id']} needs an IRC account (account), "
                "or set officerNames to plain so that its account is its ID.")
        return person["account"]
    account = person.get("account", person["id"])
    require(account == person["id"],
            f"Officer {person['id']} has the IRC account {account}, but in a fleet with plain officer names "
            "(officerNames plain) an officer's IRC account is its ID, so its IRC account, API name and "
            "Stargate ID are one name. Leave account out, or set officerNames to prefixed for a fleet "
            "installed with fleet-prefixed accounts (installer README, 'Officer names').")
    return account


def officer_names(officers, naming):
    """Give each officer its IRC account by the fleet's naming: in a fleet with plain names, every officer's
    account is its ID, so its IRC account and nick, its Subspace API agent name and its Stargate registration
    ID are one name; a fleet with fleet-prefixed names keeps the accounts its fleet.json gives."""
    for person in officers:
        person["account"] = officer_irc_account(person, naming)


def require_officer_tool_sources(cfg, source):
    paths = []
    capabilities = {}
    if cfg.get("repositories"):
        capabilities["refresh"] = 2
        paths.extend(("scripts/repo-refresh.ts", "scripts/repo-refresh-host.ts"))
    if enrolled(cfg) or subspace_mcp_url(cfg):
        capabilities["files"] = 1
        capabilities["preview"] = 1
        capabilities["sandboxFiles"] = 1
        paths.extend(("scripts/officer-files.ts", "scripts/officer-rest-files.ts", "scripts/markdown-preview.ts",
                      "scripts/officer-stdio.ts"))
    if any(person.get("githubApp") for person in cfg.get("members", [])) and officer_github_repositories(cfg):
        capabilities["github"] = 1
        paths.extend("scripts/github-" + script + ".ts" for script in
                     ("officer", "operations", "review", "wire", "local-app", "officer-mcp"))
        paths.append("scripts/officer-stdio.ts")
    teams = cfg.get("integrations", {}).get("teams") or {}
    previews = cfg.get("mockupPreviews", {})
    if previews.get("enabled"):
        capabilities["mockupPreviews"] = 1
        origin = previews.get("url")
        if isinstance(origin, str) and origin.lower().startswith("http://"):
            capabilities["mockupPreviewsHttp"] = 1
        paths.extend(mockups.SCRIPTS)
        if mockups.cloudflare(previews):
            capabilities["mockupPreviewsCloudflare"] = 1
            paths.extend(("scripts/preview-cloudflare.ts", "scripts/preview-cloudflare-worker.ts"))
    if teams.get("attachmentFileHosts"):
        capabilities["teamsAttachmentFiles"] = 1
    if reply_dispatch_enabled(cfg.get("agentDispatch")):
        capabilities["commentReplyDispatch"] = 1
        if not cfg["irc"].get("auditChannel"):
            capabilities["commentReplyOptionalAudit"] = 1
    if not capabilities:
        return
    ref = cfg["stargate"]["ref"]
    first = next((path for path in paths if path not in source.scripts), None)
    hint = " Use --no-mockup-previews to keep a pin without preview support." if first == f"scripts/{mockups.SCRIPT}" else ""
    require(first is None, f"Stargate {ref[:12]} lacks {first}. Select a newer compatible --stargate-ref.{hint}")
    require(all(source.contract.get(key) == value for key, value in capabilities.items()),
            f"Stargate {ref[:12]} has incompatible officer tool interfaces. Select a compatible --stargate-ref."
            + (" Use an HTTPS origin or --preview-url tunnel to keep an older pin." if "mockupPreviewsHttp" in capabilities else ""))


def record_launch(unit, checkout):
    """A gateway unit's launch record (fleet_sections.launch_record), as its ExecStartPre writes it as root with
    systemd's INVOCATION_ID for this start, into the directory render provides. The old record goes first, so a
    refused measurement (fleet_sections.measure_launch), or one timeout kills, leaves none. The measurement works in
    the unit's own root-only scratch directory, where the new record is staged and renamed into place before the
    directory is removed; one a killed measurement or publication left is reclaimed here."""
    require(GATEWAY_UNIT.fullmatch(unit), "Record the launch of one of the installer's gateway units.")
    path = fleet_sections.launch_record(unit)
    path.unlink(missing_ok=True)
    scratch = fleet_sections.launch_scratch(unit)
    if os.path.lexists(scratch):
        shutil.rmtree(scratch)  # Refuses a symbolic link: root's directory holds only root's scratch.
    scratch.mkdir(mode=0o700)
    try:
        launch = fleet_sections.measure_launch(checkout, os.environ.get("INVOCATION_ID", ""), APP, scratch=scratch)
        staged = scratch / f"{path.name}.staged"
        with staged.open("x", encoding="utf-8") as stream:
            os.fchmod(stream.fileno(), 0o644)
            os.fchown(stream.fileno(), 0, 0)
            stream.write(fleet_sections.encode_launch(launch))
        os.replace(staged, path)  # The scratch directory is in the records' own, so this is a rename.
    finally:
        shutil.rmtree(scratch)


def applied_stargate():
    """The checkout of the gateway's rendered entrypoint, including a pre-generation installation: the one lookup
    for commission and maintenance."""
    try:
        # Render writes this root-owned runtime file mode 0640 for the gateway group.
        return stargate_source_tools.applied_checkout(APP, Path(read_json(ETC / "gateway.json")["entrypoint"]))
    except (OSError, KeyError, TypeError, json.JSONDecodeError, subprocess.SubprocessError) as error:
        raise Invalid("Could not inspect the applied Stargate gateway. Check the installed gateway or rerun the installer.") from error


def installed_stargate():
    """The pin (repository and commit) the primary gateway runs now, or None if that cannot be established. A first
    and a final systemd sample bracket all the evidence: each active, its Job property present and empty, with the
    same MainPID and InvocationID. Between them, the Engineer's sample (engineer_observe) reads the live main process
    and its launch record, which must apply to it (the start, checkout and Bun the record measured), then that
    generation's receipt, an installer-owned file, gives the pin, which its directory name must encode. Rendered
    settings name only the next start. Only this exact pin is staged offline."""
    unit, runner = PRIMARY_GATEWAY, engineer_git.run

    def settled():
        shown, _ = engineer_observe.systemctl_show(runner, unit, "ActiveState", "MainPID", "InvocationID", "Job")
        if shown and shown.get("ActiveState") == "active" and shown.get("Job") == "":
            return shown.get("MainPID", ""), shown.get("InvocationID", "")
        return None

    try:
        first = settled()
        if not first or not first[0].isdecimal() or not fleet_sections.INVOCATION.fullmatch(first[1]):
            return None  # No invocation evidence: the launch record is not read.
        pid, invocation = first
        sample = engineer_observe.sample_gateway(unit, pid, invocation, runner, engineer_observe.process_command,
                                                 settled=True)
        found, _ = engineer_observe.running_checkout("stargate", unit, sample.process)
        if (sample.error or sample.launch is None or found is None or not sample.launch.clean
                or engineer_observe.launch_mismatch(sample.launch, found, engineer_observe.Unit(
                    unit, "active", None, invocation, sample=sample))):
            return None
        checkout = Path(found.directory)
        source = stargate_source_tools.read_checkout(checkout, engineer_observe.engineer_trust.INSTALLER_OWNERS)
        if source.ref != found.sha or not PreparedInstall.generation_of(source.pin(), checkout) or settled() != first:
            return None
        return stargate_source_tools.StargatePin(source.repo, source.ref)
    except (OSError, UnicodeError, Invalid):
        return None


def usage_guard_config(value):
    config = fields(value, "usageGuard", "enabled claude codex")
    result = {"enabled": boolean(config.get("enabled", True))}
    for provider in PROVIDERS:
        limits = {**USAGE_GUARD_DEFAULTS, **fields(config.get(provider, {}), f"usageGuard.{provider}", "warning cutoff")}
        for name, limit in limits.items():
            require(type(limit) is int and 0 <= limit < 100,
                    f"usageGuard.{provider}.{name} must be an integer from 0 to 99.")
        require(limits["cutoff"] < limits["warning"],
                f"usageGuard.{provider}.cutoff must be lower than its warning.")
        result[provider] = limits
    return result


def fleet_usage_guard(value, rear):
    guard = usage_guard_config(value)
    if guard["enabled"] and rear["harness"]["type"] != "opencode":
        guard.update(enabled=False, unsupported=True)
    return guard


def usage_guard_line(guard, rear):
    if guard.get("unsupported"):
        return "Usage guard is off for a Claude SDK rear admiral because its agent tools share the gateway user."
    if not guard["enabled"]:
        return "Usage guard is off."
    limits = ", ".join(f"{provider.title()} {guard[provider]['warning']}% warning / {guard[provider]['cutoff']}% cutoff"
                       for provider in PROVIDERS)
    return f"Usage guard is on. {rear['account']} sends ship notices. {limits}."


def usage_guard_file():
    return STATE / "usage-guard" / "quota.json"


def quota_proxy(cfg, home):
    return {"baseURL": f"http://{LOOPBACK}:{cfg['proxy']['port']}",
            "managementKeyFile": str(home / QUOTA_MANAGEMENT_KEY)}


def usage_guard_settings(cfg, home, collector_uid=None):
    rear, *captains = cfg["members"]
    source = ({"proxy": quota_proxy(cfg, home)} if collector_uid is None else
              {"snapshotFile": str(USAGE_SNAPSHOT), "snapshotOwnerUid": collector_uid, "snapshotMaxAgeMs": 120_000})
    return {
        "enabled": True,
        "sender": rear["id"],
        "captains": [{"account": person["account"], "channel": person["channel"]} for person in captains],
        "stateFile": str(usage_guard_file()),
        **source,
        "providers": {
            provider: {
                "modelPrefixes": model_prefixes,
                "limits": [
                    {"remainingPercent": cfg["usageGuard"][provider]["warning"], "action": "warn"},
                    {"remainingPercent": cfg["usageGuard"][provider]["cutoff"], "action": "pause"},
                ],
            }
            for provider, model_prefixes in USAGE_GUARD_MODELS.items()
        },
    }


def review_peers(cfg, irc, agents, medical, engineer, enabled):
    """External captain accounts on the same IRC network, for peer messages only."""
    if "captainReviewPeers" not in cfg:
        return None
    value = fields(cfg["captainReviewPeers"], "captainReviewPeers", "channel accounts", ("channel", "accounts"))
    require(enabled and irc["mode"] == "remote" and irc.get("permissionSource") != "subspace",
            "captainReviewPeers requires captainPeerMessages and standalone permissions on shared remote IRC.")
    room = channel(value["channel"], "review channel")
    require(room not in irc["channels"] and room != irc["auditChannel"] and
            all(not service or room != service.get("channel") for service in (medical, engineer)),
            "Use a separate channel for cross-fleet reviews.")
    accounts = irc_account_list(value["accounts"], "review captain")
    require(accounts and len(accounts) + len(agents) <= 50, "List review captains within the 50 agent account limit.")
    taken = claimed_irc_accounts(irc, agents, medical)
    if engineer:
        taken.add(engineer["account"].lower())
    for person in agents:
        taken.add(person["id"].lower())
        taken.update(worker["id"].lower() for worker in person["crew"])
    for account in accounts:
        pattern(account, ERGO_ACCOUNT, "review captain")
        require(account not in taken, "Review captains must be distinct from local accounts and IDs.")
    return value


def fleet_audit_channel(slug, irc, channels, installed):
    audit = standard_channels.audit(slug)
    available = audit not in channels and audit not in irc.get("compose", {}).get("channels", [])
    previous_irc = (installed or {}).get("irc", {})
    default = irc["mode"] == "local" and (
        available if installed is None else
        previous_irc.get("mode") == "local" and previous_irc.get("fleetAudit") is True
    )
    enabled = boolean(irc.get("fleetAudit", default))
    require(not enabled or available,
            f"Fleet Audit needs {audit}, already used by this fleet. Disable irc.fleetAudit to keep that channel.")
    return audit if enabled else None


def installed_fleet_config(path):
    """Read the installed object; only an absent file counts as no installed fleet."""
    try:
        saved = open_json(path, private=True)
    except FileNotFoundError:
        return None
    except PermissionError:
        raise installer_io.unreadable(f"Cannot read the installed fleet.json at {path}.") from None
    except Invalid:
        raise
    except (OSError, ValueError, RecursionError):
        raise Invalid(f"Cannot read the installed fleet.json at {path}.") from None
    return mapping(saved, "installed fleet.json")


def dispatch_enabled(settings):
    return bool(settings and any(settings.get(key) for key in ("enabled", "decisionOutcomeDms", "morningSummary")))


def reply_dispatch_enabled(dispatch):
    return bool(dispatch and dispatch.get("enabled") and dispatch.get("commentReplyWake"))


def require_reply_dispatch(dispatch):
    if reply_dispatch_enabled(dispatch):
        require(dispatch.get("assignmentRequests", True),
                "Reply dispatch needs agentDispatch.assignmentRequests. Enable it or turn off agentDispatch.commentReplyWake.")


def api_bearer(value, label):
    require(isinstance(value, str) and len(value) <= 16384 and re.fullmatch(JWT, value),
            f"Invalid {label}: expected a bearer JWT.")
    return value


def validate_api_credentials(api, options, private):
    """Check both API bearer credentials together, including any token kept from the prepared inputs."""
    dispatch = options if dispatch_enabled(options) else None
    token = private.get("apiToken", "")
    if api and api.get("enrolment"):
        # Officers enrol with the fleet's enrolment token, so no administrator token is kept on the VM.
        require(token == "", "api.enrolment keeps no administrator token on the VM: remove apiToken from the "
                "secrets file. The hosted API's administrators register the fleet, and its officers enrol "
                "themselves.")
    elif api:
        api_bearer(token, "apiToken")
    else:
        require(token == "", "An API token requires API configuration.")
    dispatch_token = private.get("rearAdmiralApiToken") or None
    if (dispatch or {}).get("decisionOutcomeDms"):
        require(dispatch_token is None, "Decision outcome DMs use signed officer access. Remove rearAdmiralApiToken.")
    if (dispatch or {}).get("fleet"):
        require(dispatch_token is None, "Dispatch fleet overrides use signed officer access. Remove rearAdmiralApiToken.")
    if dispatch and (dispatch_token is not None or not api.get("enrolment")):
        require(dispatch_token is not None, "Agent dispatch is on: supply rearAdmiralApiToken in the secrets file, a "
                "bearer token for the rear admiral's own Subspace API agent identity (rank rearAdmiral, in this fleet).")
        api_bearer(dispatch_token, "rearAdmiralApiToken")
        # The dispatcher must act as the rear admiral; an administrator's token is refused by Stargate.
        require(dispatch_token != token, "rearAdmiralApiToken must be the rear admiral agent's own token, not apiToken, "
                "which belongs to an organisation administrator.")
    elif not dispatch:
        require(dispatch_token is None, "rearAdmiralApiToken is only for agent dispatch. Remove it, or switch "
                "agentDispatch.enabled on.")
    return token, dispatch_token


def checkout_registry(*, allow_unreadable=False):
    path = ETC / "fleet-checkouts.json"
    if allow_unreadable and not os.access(path, os.R_OK):
        return []
    try:
        path.lstat()
    except FileNotFoundError:
        return []
    return read_json(path, private=True)


# Where validate() puts credentials in the settings it returns: effective-config redacts these paths. Add a path here
# with any new credential-bearing field in validate()'s result.
EFFECTIVE_PRIVATE_PATHS = frozenset({
    ("proxy", "key"), ("passwords",), ("operatorPassword",), ("historyPassword",), ("token",),
    ("agentDispatch", "token"), ("incidentMonitoringEnv",), ("agentsview", "databaseUrl"), ("agentsview", "readerUrl"),
    # File names in the secrets directory, but a pasted token would otherwise print.
    ("sites", "readGateway", "credential"), ("sites", "fleetRead", "credential"),
})
# The settings validate() reports at a root other than where fleet.json sets them: the raw input path, and whether
# the effective value is that input's own value (so it can be written back there) or one validate() reshapes.
# effective-config publishes this with the settings, so a reader of a report knows where each one is set.
EFFECTIVE_INPUT_PATHS = {
    "protectedBranches": {"input": ("githubPolicy", "protectedBranches"), "sameShape": True},
    **{root: {"input": ("githubPolicy", root), "sameShape": False}
       for root in ("captainMergeRepositories", "captainMergeTargets", "peerMergeAuthors", "workflowRepositories")},
}


def liaison_policy(person):
    """Resolve the captain's read-only policy once, independently of the workers' coding sessions."""
    person.update(directPublication=False, completionWake=False)
    harness = person["harness"]
    explicit = harness["permissions"]
    worktrees = STATE / "agents" / person["id"] / "worktrees"
    base = workspace_reads("captain", None, worktrees=worktrees)
    # OpenCode uses the last matching rule. Keep the operator's ordering,
    # including ask rules. A leading deny-all supplies the starter default.
    reads = {"read", "glob", "grep", "skill", "external_directory"}
    deny = base[0]
    protected = [r for r in base if r["action"] == "read" and r["effect"] == "deny"]

    def restricted(rule):
        # A request for approval must never turn a forbidden write into an option.
        if rule["effect"] == "ask" and rule["action"] not in reads | {"stargate_mail"}:
            return {**rule, "effect": "deny"}
        return rule

    restrictions = []
    if explicit:
        defaults = [r for r in base if r["action"] in reads and r["effect"] == "allow"]
        base = [deny]
        for index, rule in enumerate(explicit):
            if index == 0 and rule == deny and len(explicit) > 1:
                continue
            if rule == {"action": "*", "resource": "*", "effect": "allow"}:
                restrictions.extend(defaults)
            elif rule["effect"] != "allow" or rule["action"] in reads:
                restrictions.append(restricted(rule))
    base.extend({"action": "shell", "resource": command, "effect": "allow"}
                for command in ("git status", "git status --short", "git log -1", "git diff --stat"))
    restrictions.extend(restricted(rule) for rule in harness["extraPermissions"] if rule["effect"] != "allow")
    # Inherited read prompts must not override a credential denial. Keep
    # the standard .env.example exception only on the unmodified read policy.
    if explicit or any(r["action"] == "read" and r["effect"] == "ask" for r in restrictions):
        restrictions.extend(protected)
    harness.update(operatorRulesFrom=len(base), permissions=[*base, *restrictions], extraPermissions=[])


def validate(config, credentials, check_files=True, installed=None, checkout_rows=None, engine_rows=None):
    cfg = config
    context = fleet_context(cfg)
    slug, plain, naming = context.slug, context.plain, context.naming
    require(isinstance(cfg["captains"], list), "Captains must be an array.")
    officers = [member(person) for person in [cfg["rearAdmiral"], *cfg["captains"]]]
    officer_names(officers, naming)
    require(not {"crew", "crewNames", "crewIds", "crewScheduling", "humanControlled"} & officers[0].keys(), "Only captains may declare crew.")
    require("sessionRoot" not in officers[0], "Only captains take sessionRoot: the rear admiral works in its "
            "reference checkout of the first repository.")
    api = context.api
    require_api_skill(api)
    irc = irc_config(cfg["irc"], context, check_files)
    require(irc.get("permissionSource") != "subspace" or not loopback_api(api),
            f"The bundled API on loopback port {SUBSPACE_API_PORT} cannot supply irc.permissionSource. "
            "Select an API with signed fleet IRC permissions.")
    captain_ids = [person["id"] for person in officers[1:]]
    trouble = standard_channels.problem(slug, captain_ids, plain)
    require(trouble is None, trouble)
    # The rear admiral's room is Starbase; each captain's is its ship channel.
    officer_rooms = [irc["starbaseChannel"], *(standard_channels.ship(slug, captain_id, plain) for captain_id in captain_ids)]
    for index, (person, room) in enumerate(zip(officers, officer_rooms, strict=True)):
        if "channel" in person:
            label = "rearAdmiral.channel" if index == 0 else f"Captain {person['id']}'s channel"
            require(person["channel"] == room, not_standard(slug, label, person["channel"], room, plain))
    channels = standard_channels.standard(slug, captain_ids, plain)
    for name in channels:
        channel(name, "standard IRC channel")
    # Stargate joins at most 20 channels per registration, and the rear admiral joins every standard one.
    require(len(channels) <= 20, f"Use at most 18 captains: the rear admiral joins Starbase, {irc['commandChannel']} "
            "and every ship channel, and Stargate joins at most 20 channels.")
    irc.update(channels=channels, auditChannel=fleet_audit_channel(slug, cfg["irc"], channels, installed))
    # Each role's default model, then the fleet's harness, then its captain or rearAdmiral block, then the officer's.
    fleet_harness = cfg.get("harness", {})
    require(isinstance(fleet_harness, dict), "harness must be an object.")
    roles = {key: fields(fleet_harness.get(key, {}), f"harness.{key}", "family model effort extraPermissions")
             for key in ROLE_HARNESS.values()}
    shared = {key: val for key, val in fleet_harness.items() if key not in roles}
    hulls = {role: harness_config(roles[key], harness_config(shared, {"type": "opencode", **OFFICER_DEFAULTS[role],
                                                                         "permissions": None}))
             for role, key in ROLE_HARNESS.items()}
    crew = crew_config(cfg.get("crew", {}), {family: {"count": 2, "model": model} for family, model in FAMILIES.items()})
    captain_tools = pattern(cfg.get("captainTools", "standard"), r"standard|delegate", "captain tool policy")
    build_capacity = pattern(cfg.get("sharedBuildCapacity", "coordinated"), r"coordinated|flock",
                             "shared build capacity policy")
    local_repositories = repository_config(cfg.get("repositories", []))
    if checkout_rows is None:
        checkout_rows = checkout_registry(allow_unreadable=True)
    repositories = fleet_checkout.saved_registry(local_repositories, repository_config(checkout_rows))
    agents = []
    for index, (person, room) in enumerate(zip(officers, officer_rooms, strict=True)):
        role = "captain" if index else "rear_admiral"
        officer = {key: val for key, val in person.items() if key not in ("crew", "crewNames", "crewIds", "crewScheduling")}
        agents.append({**officer, "role": role, "channel": room, "crew": [],
                       "harness": harness_config(person.get("harness", {}), hulls[role]),
                       "memory": memory_config(memory.limits, person.get("memory", {}), f"{person['id']}'s memory")})
        if role != "captain":
            continue
        crew_names = person.get("crewNames", {})
        require(isinstance(crew_names, dict), "crewNames must be an object keyed by crew slot.")
        teams = crew_config(person.get("crew", {}), crew)
        slots = {f"{family}-{slot}" for family, team in teams.items() for slot in range(1, team["count"] + 1)}
        require(crew_names.keys() <= slots, "crewNames may name only enabled crew slots.")
        scheduling = person.get("crewScheduling", {})
        require(isinstance(scheduling, dict) and scheduling.keys() <= slots
                and all(mode in ("human", "shared") for mode in scheduling.values()),
                "crewScheduling must map enabled slots to human or shared.")
        require(not scheduling or repositories, "crewScheduling requires a repository.")
        if boolean(person.get("humanControlled", False)):
            require(repositories, "humanControlled requires a repository.")
            require(slots and crew_names.keys() == slots, "humanControlled requires named crew in every slot.")
            require("shared" not in scheduling.values(), "humanControlled cannot include shared crew.")
            scheduling = dict.fromkeys(slots, "human")
        crew_ids = person.get("crewIds", {})
        require(isinstance(crew_ids, dict) and crew_ids.keys() <= slots
                and all(isinstance(value, str) and re.fullmatch(CREW_ID, value) for value in crew_ids.values()),
                "crewIds may give only enabled crew slots their installed crew IDs.")
        if not slots:
            continue
        require(agents[-1]["harness"]["type"] == "opencode",
                f"Captain {person['id']} uses claude-sdk, which cannot host crew: crew run inside their captain's "
                "OpenCode server through Stargate's crew plugin. Set this captain's crew counts to 0.")
        # Crew work in Git worktrees of their captain's checkouts, so a fleet without repositories has none.
        if repositories:
            require(len(repositories) <= MAX_CREW_REPOSITORIES,
                    f"Captains with crew support at most {MAX_CREW_REPOSITORIES} repositories.")
            roster = crew_roster(person, teams, crew_names, slug, crew_ids)
            require(len(roster) * len(repositories) <= MAX_CREW_CONTEXTS,
                    f"Crew times repositories must not exceed {MAX_CREW_CONTEXTS} per captain (Stargate's crew limit).")
            for worker in roster:
                if worker["slot"] in scheduling:
                    worker["scheduling"] = scheduling[worker["slot"]]
            agents[-1]["crew"] = roster
    if plain:
        # A fleet installed before plain names keeps the crew names it has, unique per captain as they were.
        check_crew_names(agents)
    applications = [person["githubApp"] for person in agents if "githubApp" in person]
    for key in ("appId", "installationId", "botId"):
        require(len({app[key] for app in applications}) == len(applications), "Each fleet member needs a distinct GitHub App identity.")
    require(len({person["id"] for person in agents}) == len(agents), "Rear-admiral and captain IDs must be unique.")
    accounts = {person["account"].lower() for person in agents}
    require(len(accounts) == len(agents), "Member SASL accounts must be unique.")
    require(not accounts.intersection(name.lower() for name in irc["allowedAccounts"]), "Human and fleet SASL accounts must differ.")
    dashboard = listener(cfg.get("dashboard", {}), "dashboard", 8070, True)
    view_options = fields(cfg.get("agentsview", {}), "agentsview", "enabled port embed historyPort")
    view = {"enabled": boolean(view_options.get("enabled", True)),
            "port": port(view_options.get("port", 8080), "agentsview.port")}
    if "embed" in view_options:
        view["embed"] = boolean(view_options["embed"])
    proxy = fields(cfg.get("proxy", {}), "proxy", "port requestRetries")
    proxy_port = port(proxy.get("port", PROXY_PORT), "proxy.port")
    retries = proxy.get("requestRetries", 2)
    require(type(retries) is int and 0 <= retries <= 10, "Proxy requestRetries must be between 0 and 10.")
    # Offline validation accepts the last resolution. Install and upgrade resolve the default in checked_install.
    stargate = stargate_config(cfg.get("stargate", {}), "Stargate source")
    stargate_api = stargate["api"]
    listeners = [dashboard["port"], proxy_port]
    if view["enabled"]:
        listeners.append(view["port"])
    if stargate_api:
        listeners.append(stargate_api["port"])
    if irc["mode"] == "local":
        listeners += [6667 if irc["tls"] else irc["port"], irc["compose"]["tlsPort"], 8097]
    memory_options = memory_config(memory.config, cfg.get("memory", {}))
    previews = fields(cfg.get("mockupPreviews", {}), "mockupPreviews", "enabled port url backend cloudflareCredentialsFile",
                      hint="The fleet's web server serves previews on a private name itself: declare a previews "
                      "site in sites (installer README, 'Operator sites').")
    previews = {**previews, "enabled": boolean(previews.get("enabled", True)) and bool(cfg["captains"]),
                "port": port(previews.get("port", mockups.PORT), "mockupPreviews.port")}
    if "url" in previews:
        try:
            previews["url"] = mockups.origin(previews["url"])
        except fleet_records.Refused as error:
            raise Invalid(str(error)) from None
    try:
        previews["backend"] = mockups.backend(previews)
    except fleet_records.Refused as error:
        raise Invalid(str(error)) from None
    if check_files and previews["enabled"] and mockups.cloudflare(previews):
        path = Path(previews["cloudflareCredentialsFile"])
        private = read_json(path, private=True)
        require(isinstance(private, dict)
                and set(private) == {"accountId", "worker", "apiToken", "accessAudience", "accessTeam"}
                and all(isinstance(value, str) and value for value in private.values())
                and re.fullmatch(r"[a-f0-9]{32}", private["accountId"])
                and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", private["worker"])
                and re.fullmatch(r"https://[a-z0-9-]+\.cloudflareaccess\.com", private["accessTeam"]),
                "Expected a Cloudflare publisher JSON credentials file.")
    officer_web = officer_code.config(cfg.get("officerCode"), check_files)
    # Every fleet service's loopback port, on or off, by the service keys web.UPSTREAMS and the firewall use.
    history_port = port(view_options.get("historyPort", agentsview.READER_PORT), "agentsview.historyPort")
    ports = {"dashboard": dashboard["port"], "proxy": proxy_port, "agentsview": view["port"],
             "agentsview-history": history_port, "previews": previews["port"],
             "stargate-api": stargate_api["port"] if stargate_api else STARGATE_API_PORT,
             "subspace-api": SUBSPACE_API_PORT, "subspace-agent-api": SUBSPACE_AGENT_API_PORT,
             "postgres": SUBSPACE_DATABASE_PORT}
    occupied = ({ports[key] for key in ("subspace-api", "subspace-agent-api", "postgres")}
                if memory_options["localApi"] else set())
    if mockups.local(previews) or officer_web:
        occupied |= loopback_api_ports(api)
    if mockups.local(previews):
        require(previews["port"] >= 1024, "The unprivileged preview port must be at least 1024.")
        require(previews["port"] not in occupied, "The preview port conflicts with a local Subspace API service.")
        listeners.append(previews["port"])
    officer_hosts = []
    if officer_web:
        routes = officer_code.roster(officer_web, agents)
        require(routes, "OfficerCode needs at least one OpenCode officer.")
        officer_hosts = [(officer_web["address"], 443, urlsplit(route["url"]).hostname) for route in routes.values()]
    require(len(set(listeners)) == len(listeners), "Fleet listeners need distinct ports.")
    # The services a site may name, when on; and every port a service has or may have, which a site reaches only
    # by naming the service, with that upstream's guards (the API's development sign-in block, say).
    on = {"agentsview": view["enabled"], "stargate-api": bool(stargate_api), "previews": mockups.local(previews),
          "subspace-api": memory_options["localApi"] or loopback_api(api)}
    services = {key: value if on.get(key, True) else None for key, value in ports.items()}
    # Each port's owner, as a refused site names it.
    owners = {number: f"the {key} service's" for key, number in reversed(ports.items())}
    owners.update((number, "the api block's Subspace API") for number in loopback_api_ports(api))
    allocated = engine_ports() if engine_rows is None else engine_rows
    engines = {number: engine_owner(officer) for officer, number in allocated.items()}
    reserved = {**{number: owners.get(number, "a fleet listener's") for number in {*listeners, *occupied}}, **engines}
    sites = web.config(cfg.get("sites"), services, reserved, officer_hosts, owners,
                       fleet_api=api, officer=officer_web)
    nett_access = nett_install.config(cfg.get("nettAccess"), sites, agents, web.secret_name, web.PRIVATE)
    local_gateway = web.loopback_gateway(cfg.get("loopbackGateway"), sites, services, agents,
                                         reserved=reserved, officer_code_enabled=bool(officer_web))
    # The web server's private listeners, and the other loopback services its sites name: no engine may take
    # their ports.
    web_ports = {site["port"] for site in sites} | {site["target"] for site in sites if type(site["upstream"]) is int}
    if local_gateway:
        web_ports.update(local_gateway["enginePorts"].values())
    listeners.extend(sorted((web_ports | ({443} if officer_web else set())) - set(listeners)))
    require(not (api or {}).get("fleetApiUrl") or stargate_api,
            "api.fleetApiUrl is the address of Stargate's Fleet API, which is off: set stargate.api, or remove it.")
    checkout = fleet_checkout.settings(cfg.get("fleetCheckout"), local_repositories,
                                       (api or {}).get("enrolment"), stargate_api)
    if checkout:
        require(all(person["harness"]["type"] == "opencode" for person in agents),
                "fleetCheckout needs all officers on the same OpenCode fleet gateway.")
    peer_messages = boolean(cfg.get("captainPeerMessages", False))
    dispatch_options = cfg.get("agentDispatch", {})
    dispatch = agent_dispatch_config(dispatch_options, api, agents)
    bind_channel_status(api or {}, dispatch_options, slug)
    require_reply_dispatch(dispatch)
    monitoring = incident_monitoring_config(cfg.get("incidentMonitoring", []), api, dispatch, agents[0]["harness"]["type"])
    operators = linux_users(cfg.get("operatorUsers", []), "operatorUsers")
    github_policy = fields(cfg.get("githubPolicy", {}), "githubPolicy",
                           "protectedBranches captainMergeRepositories captainMergeTargets peerMergeAuthors "
                           "workflowRepositories crewSignedPublicationRepositories")
    protected = github_policy.get("protectedBranches", ["main", "master", "release/*"])
    require(isinstance(protected, list) and all(isinstance(branch, str) for branch in protected),
            "githubPolicy.protectedBranches must be an array of branch patterns.")
    protected = [pattern(branch, r"[a-zA-Z0-9*?._/-]{1,120}", "GitHub protected branch pattern") for branch in protected]
    merge_checkouts = policy_repositories(github_policy, "captainMergeRepositories", repositories)
    merge_targets = captain_merge_targets(github_policy, repositories)
    require(not merge_targets.keys() & merge_checkouts.keys(),
            "Use only one captain merge policy per repository.")
    peer_authors = peer_merge_authors(github_policy, repositories, merge_checkouts.keys() | merge_targets.keys(),
                                     applications)
    workflow_repos = sorted(set(policy_repositories(github_policy, "workflowRepositories", repositories).values()))
    signed_repos = policy_repositories(github_policy, "crewSignedPublicationRepositories", repositories)

    private = fields(credentials, "secrets", "proxyKey ircPasswords ircOperatorPassword ircHistoryPassword apiToken rearAdmiralApiToken incidentMonitoringEnv agentsviewDatabaseUrl agentsviewReaderUrl", ["proxyKey"])
    if {"agentsviewDatabaseUrl", "agentsviewReaderUrl"} & private.keys():
        view["databaseUrl"], view["readerUrl"] = agentsview.postgres_urls(
            private.get("agentsviewDatabaseUrl"), private.get("agentsviewReaderUrl"), allow_managed=True)
        view["historyPort"] = history_port
        if view["enabled"]:
            if agentsview.managed_postgres(view["databaseUrl"]):
                require(SUBSPACE_DATABASE_PORT not in listeners, "The bundled PostgreSQL needs its own listener.")
                occupied.add(SUBSPACE_DATABASE_PORT)
            require(view["historyPort"] not in [*listeners, *occupied],
                    "The AgentsView officer history listener conflicts with another service.")
            listeners.append(view["historyPort"])
    require(not (view["enabled"] and view.get("embed") and not view.get("databaseUrl")),
            "agentsview.embed requires a PostgreSQL database URL.")
    for number in slack_participant_ports(agents):
        require(number not in engines, f"Slack participant engine port {number} is {engines.get(number)} port.")
        require(number not in listeners and number not in occupied,
                f"Slack participant engine port {number} conflicts with a fleet listener.")
    monitoring_env = incident_monitoring_environment(monitoring, private.get("incidentMonitoringEnv", {}))
    proxy_key = pattern(private["proxyKey"], r"[a-zA-Z0-9_=-]{20,256}", "proxy client key")
    passwords = private.get("ircPasswords", {})
    require(isinstance(passwords, dict), "ircPasswords must be an object.")
    medical = medical_config(cfg.get("medical", {}), irc, agents)
    require(not (irc.get("permissionSource") == "subspace" and medical and medical["target"]),
            "Medical IRC messages require standalone permissions for their service account.")
    engineer = engineer_config(cfg.get("engineer", {}), irc, agents, medical)
    required = {person["account"] for person in agents}
    operator_password = private.get("ircOperatorPassword")
    permitted = required
    if irc["mode"] == "local":
        operator = irc["compose"]["operator"]
        require(operator not in accounts, "The Ergo operator account must differ from fleet accounts.")
        permitted = (required | set(irc["allowedAccounts"])) - {operator}
        ergo_password(operator_password)
        for account in required | set(irc["allowedAccounts"]):
            pattern(account, ERGO_ACCOUNT, "local Ergo account")
    else:
        require(operator_password is None, "An IRC operator password requires local mode.")
    if irc["auth"] == "certificate":
        # With certificates no IRC password exists for an officer, so none is accepted or stored.
        require(not {name.lower() for name in passwords} & accounts,
                "Officers sign in to IRC with certificates (irc.auth certificate, the default with a remote server), "
                "so the secrets file keeps no IRC password for the rear admiral or a captain. Remove their entries "
                "from ircPasswords, or set irc.auth to password to keep signing in with passwords.")
    else:
        require(required <= passwords.keys(), "Supply an IRC password for the rear admiral and every captain.")
    require(passwords.keys() <= permitted, "ircPasswords names an account that is not the rear admiral's or a captain's. "
            "Crew have no IRC accounts. Local mode also accepts passwords for allowlisted humans.")
    for password in passwords.values():
        irc_password(password, irc, "IRC password")
    suco_reads = suco.validate(cfg, api, check_files=check_files)
    token, dispatch_token = validate_api_credentials(api, dispatch_options, private)
    if api and api.get("enrolment"):
        require(any(person["harness"]["type"] == "opencode" for person in agents),
                "api.enrolment needs an OpenCode officer: the shared gateway that holds the officers' keys serves "
                "OpenCode officers, and a fleet of Claude Agent SDK officers has none. With a local API, "
                "subspace-setup --agent-listener enables the legacy listener instead.")
        require(not api.get("channelStatus") or all(person["harness"]["type"] == "opencode" for person in agents),
                "api.channelStatus requires every officer on the shared OpenCode gateway. "
                "With a separate Claude SDK officer, omit api.channelStatus to keep ordinary messages.")
        if irc.get("permissionSource") == "subspace":
            require(all(person["harness"]["type"] == "opencode" for person in agents),
                    "Subspace IRC permissions require every officer to share the OpenCode gateway.")
    require(not any(repo["private"] for repo in repositories.values()) or len(applications) == len(agents),
            "Private repositories require a distinct GitHub App for the rear admiral and every captain.")
    for person in agents:
        if person.get("humanControlled"):
            liaison_policy(person)
            if peer_messages or (dispatch and dispatch["enabled"]):
                fleet_ipc_policy(person["harness"]["permissions"], f"Captain {person['id']}'s harness.permissions")
            continue
        delegate = person["role"] == "captain" and captain_tools == "delegate" and bool(person["crew"])
        person.update(directPublication=not delegate, completionWake=True)
        if delegate:
            person["delegatesCoding"] = True
        if (person["role"] == "captain" and (app := person.get("githubApp"))
                and app.get("contents", "write") == "write"):
            if merge_checkouts:
                person["mergeCheckouts"] = merge_checkouts
            if merge_targets:
                person["mergeTargets"] = merge_targets
            if delegate and signed_repos:
                person["signedPublicationRepos"] = signed_repos
        starter = person["harness"]["permissions"] is None
        if starter:
            references = STATE / "references" / person["id"] if cfg.get("repositories") else None
            worktrees = STATE / "agents" / person["id"] / "worktrees" if person["crew"] else None
            person["harness"]["permissions"] = default_permissions(person["role"], references, delegate=delegate,
                                                                   worktrees=worktrees)
        # Where the operator's own rules begin, an explicit harness.permissions or else extraPermissions: a grant
        # the installer adds goes before them (harness_permissions), so they have the last word.
        person["harness"]["operatorRulesFrom"] = len(person["harness"]["permissions"]) if starter else 0
        if extra := person["harness"]["extraPermissions"]:
            # After the starter policy or an explicit harness.permissions, so the operator's rules win.
            person["harness"]["permissions"] = [*person["harness"]["permissions"], *extra]
        if (peer_messages or (dispatch and dispatch["enabled"])) and person["crew"]:
            fleet_ipc_policy(person["harness"]["permissions"], f"Captain {person['id']}'s harness.permissions")
    if api:
        # fleetctl register records the officers, their ships and the standard channels in the API.
        try:
            fleet_records.check(slug, fleet_records.roster({"members": agents, "irc": irc, "officerNames": naming}))
        except fleet_records.Refused as error:
            raise Invalid(str(error)) from None
    integrations = integrations_config(cfg)
    check_officer_slack(agents, integrations["slack"])
    tools = toolchain_config(cfg.get("toolchains", {}))
    return {
        "slug": slug, "name": string(cfg["name"], "fleet name"), "officerNames": naming, "members": agents, "irc": irc,
        "medical": medical, "engineer": engineer,
        "agentEgress": agent_egress(cfg.get("agentEgress", [])),
        "repositories": repositories,
        "fleetCheckout": checkout,
        "repositoryNotes": repository_notes(cfg.get("repositories", [])),
        "repositoryChecks": repository_checks(cfg.get("repositories", [])),
        "integrations": integrations, "operators": operators, "protectedBranches": protected,
        "captainMergeRepositories": sorted(set(merge_checkouts.values())),
        "captainMergeTargets": {github_repository(repositories[key]["url"]): target
                                for key, target in merge_targets.items()},
        **({"peerMergeAuthors": peer_authors} if peer_authors else {}),
        "workflowRepositories": workflow_repos,
        "toolchains": tools,
        "systemPackages": toolchains.package_config(cfg.get("systemPackages", [])),
        # The base screenshot tools (lib/screenshots.py): on unless fleet.json says "screenshots": false.
        "screenshots": boolean(cfg.get("screenshots", True)),
        "sucoReads": suco_reads,
        "mockupPreviews": previews, "impeccable": boolean(cfg.get("impeccable", True)),
        "officerCode": officer_web, "sites": sites, "loopbackGateway": local_gateway,
        **({"nettAccess": nett_access} if nett_access else {}),
        "maintenance": maintenance_config(cfg.get("maintenance", {}), repositories, tools),
        "stargate": {**stargate, "ref": stargate["ref"] or STARGATE_REF},
        "dashboard": dashboard, "agentsview": view, "api": api,
        "agentDispatch": dispatch and {**dispatch, "token": dispatch_token},
        "incidentMonitoring": monitoring, "incidentMonitoringEnv": monitoring_env,
        "usageGuard": fleet_usage_guard(cfg.get("usageGuard", {}), agents[0]),
        "proxy": {"port": proxy_port, "requestRetries": retries, "key": proxy_key},
        "passwords": passwords, "operatorPassword": operator_password, "token": token, "listeners": listeners,
        "historyPassword": history_password(irc, private),
        "captainTools": captain_tools,
        "sharedBuildCapacity": build_capacity,
        "captainPeerMessages": peer_messages,
        "captainReviewPeers": review_peers(cfg, irc, agents, medical, engineer, peer_messages),
        "memory": memory_options,
    }


def json_text(data):
    return json.dumps(data, indent=2, ensure_ascii=True) + "\n"


def mark_install_pending():
    """Record that the install changed something, before publishing it: install.sh restarts the units, and reloads
    systemd first (reload_pending_units), whatever the change, so unit files a failed run left on disk load too."""
    if TRACK_INSTALL_CHANGES.get():
        (STATE / "pending").touch()


def write(path, content, mode=0o600, group="root", *, pending=True, durable=False, no_acl=False):
    """Install a root-owned file, marking the install pending before publishing a change unless opted out; with
    no_acl, without any access ACL (installer_io.install_text)."""
    uid = installer_io.ROOT_UID
    if group == "root":
        gid = installer_io.ROOT_GID
    elif isinstance(group, int):
        gid = group
    else:
        gid = group_id(group)
    installer_io.install_text(path, content, mode, uid, gid, durable=durable, no_acl=no_acl,
                              before_publish=(lambda _staged: mark_install_pending()) if pending else None)


def run(*args, user=None, quiet=False):
    command = [str(arg) for arg in args]
    if user:
        command = ["runuser", "-u", user, "--", *command]
    subprocess.run(command, check=True, stdout=subprocess.DEVNULL if quiet else None)


def app_key(path):
    try:
        with private_directory(path.parent.parent) as root:
            require(root is not None, f"Missing secrets directory for GitHub App key at {path}.")
            with private_directory(path.parent.name, root) as agent:
                require(agent is not None, f"Missing agent secrets directory for GitHub App key at {path}.")
                key = private_file(path.name, dir_fd=agent).decode("ascii")
    except (OSError, UnicodeError):
        raise Invalid(f"Cannot read the private GitHub App key at {path}.") from None
    require(
        len(key) <= 65536 and re.fullmatch(
            r"-----BEGIN (RSA |)PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END \1PRIVATE KEY-----\r?\n?",
            key,
        ),
        f"Expected an unencrypted GitHub App private key at {path}.",
    )
    return key


def app_keys(people, directory, saved_people=()):
    previous = {person["id"]: person.get("githubApp") for person in saved_people}
    keys = {}
    for person in people:
        if "githubApp" not in person:
            continue
        agent_id = person["id"]
        path = directory / agent_id / "github-app.pem" if directory else None
        old = previous.get(agent_id)
        same_app = old and all(old[key] == person["githubApp"][key] for key in ("appId", "installationId", "clientId"))
        if (path is None or not os.path.lexists(path)) and same_app:
            path = ETC / "github-apps" / agent_id / "github-app.pem"
        require(path is not None, f"Supply the GitHub App key for {agent_id} in a secrets directory.")
        keys[agent_id] = app_key(path)
    return keys


def extra_sources(cfg, directory, partial=False):
    integrations = cfg["integrations"]
    slack = slack_members(cfg)
    quota = "reportChannel" in integrations["usage"]
    with private_directory(directory) as root:
        if root is None:
            require(partial or not (slack or quota or cfg["medical"]), "Integration credentials require a secrets directory.")
            return {}
        cloud = collect_cloud(root, [person["id"] for person in cfg["members"]])
        files = {(agent, "cloud", name): contents
                 for agent, entries in cloud.items() for name, contents in entries.items()}
        for agent in slack:
            with private_directory(agent, root) as agent_dir:
                require(partial or agent_dir is not None, f"Supply Slack credentials in {slack_owner(cfg, agent)} secrets directory.")
                if agent_dir is not None:
                    for name in (*SLACK_TOKEN_FILES, *slack_participant_secrets(cfg, agent)):
                        contents = private_file(name, optional=partial, dir_fd=agent_dir)
                        if contents is not None:
                            files[agent, name] = contents
        if quota or cfg["usageGuard"]["enabled"]:
            contents = private_file("proxy-management-key", optional=partial or not quota, dir_fd=root)
            if contents is not None:
                files["proxy-management-key",] = contents
        if enrolled(cfg):
            # Optional on every run: an upgrade keeps the installed token, and enrolled officers need none.
            contents = private_file(ENROLMENT_TOKEN, optional=True, dir_fd=root)
            if contents is not None:
                files[ENROLMENT_TOKEN,] = contents
        if cfg["medical"]:
            files.update(service_secrets(root, "medical", (SENTRY_TOKEN, MEDICAL_IRC_PASSWORD), optional=partial))
        if cfg["engineer"] or cfg["irc"]["mode"] == "local":
            # Read on local IRC with the Engineer off too, to refuse it: the installer owns local passwords.
            path = engineer_credentials.IRC_PASSWORD
            files.update(service_secrets(root, path[0], (path,), optional=True))
    return files


def service_secrets(root, service, paths, *, optional):
    files = {}
    with private_directory(service, root) as directory:
        require(optional or directory is not None, f"Supply credentials in the {service} secrets directory.")
        if directory is not None:
            for path in paths:
                contents = private_file(path[-1], optional=optional, dir_fd=directory)
                if contents is not None:
                    files[path] = contents
    return files


def extra_snapshot(cfg, directory, previous, prune, *, installed, deferred):
    """Resolve supplied and cached service credentials. previous is the decoded protected cache (empty when a
    non-root plan defers the cache check); installed is the installed fleet.json,
    whose roles' IRC accounts (installed_irc_claims) are resolved only to decide a first local Engineer claim."""
    files = extra_sources(cfg, directory, partial=not prune) if directory else {}
    supplied = files.get(engineer_credentials.IRC_PASSWORD)
    provisioned = provisioned_local_accounts(previous)
    if deferred:
        engineer_credentials.supplied_password(cfg, supplied)
        engineer = {}
    else:
        claimed = claimed_irc_accounts(cfg["irc"], cfg["members"], cfg["medical"])
        engineer = engineer_credentials.resolve(previous.get("engineer", {}), cfg, supplied, prune, claimed,
                                                lambda: installed_irc_claims(installed) | provisioned)
    tokens = {} if prune else previous.get("tokens", {}).copy()
    # Slack tokens by officer. An upgrade keeps tokens it is not given, as for other credentials; pruning keeps
    # only those of officers whose Slack bot is configured, from the secrets directory.
    slack_tokens = {} if prune else {agent: entries.copy() for agent, entries in previous.get("slack", {}).items()}
    for agent in slack_members(cfg):
        app = slack_app_id(cfg, agent)
        slack = slack_tokens.setdefault(agent, {})
        replaced = slack.get("appId", app) != app
        if replaced:
            # The tokens belong to a Slack app: none kept for the officer's previous app may pair with the new one.
            slack = slack_tokens[agent] = {}
        for name, prefix in SLACK_TOKEN_FILES.items():
            if (agent, name) in files:
                slack[name] = pattern(files[agent, name].decode("ascii").strip(), fr"{prefix}-[a-zA-Z0-9-]{{8,512}}", name)
            require(name in slack, f"Supply {name} in {slack_owner(cfg, agent)} secrets directory"
                    + (f": its Slack app changed to {app}, so both of the new app's tokens are needed." if replaced
                       else "."))
        endpoints = slack_participant_secrets(cfg, agent)
        for name in {"slack-participant-authorization", "slack-decision-relay-token"} - endpoints.keys():
            slack.pop(name, None)
        for name, (endpoint, expression) in endpoints.items():
            if (agent, name) in files:
                try:
                    credential = files[agent, name].decode("ascii").strip()
                except UnicodeDecodeError:
                    raise Invalid(f"Invalid {name}.") from None
                origin = slack_origin(endpoint)
                previous_secret = previous.get("slack", {}).get(agent, {}).get(name)
                require(not previous_secret or previous_secret["origin"] == origin or previous_secret["value"] != credential,
                        f"Replace {name} when the endpoint changes.")
                slack[name] = {"origin": origin, "value": pattern(credential, expression, name)}
            participant_secret(slack, name, endpoint)
        # Installed copies from before this record are taken to be the configured app's.
        slack["appId"] = app
    for name in SLACK_TOKEN_FILES:
        configured = [slack_tokens[agent][name] for agent in slack_members(cfg)]
        require(len(set(configured)) == len(configured), f"Each Slack bot needs its own {name}: two officers share one.")
    if ("proxy-management-key",) in files:
        tokens["proxy-management-key"] = pattern(files["proxy-management-key",].decode("ascii").strip(), r"[a-zA-Z0-9_=-]{20,256}", "proxy management key")
    if enrolled(cfg):
        if (ENROLMENT_TOKEN,) in files:
            try:
                tokens[ENROLMENT_TOKEN] = pattern(files[ENROLMENT_TOKEN,].decode("ascii").strip(), ENROLMENT_TOKEN_TEXT,
                                                  "fleet enrolment token")
            except (Invalid, UnicodeDecodeError):
                raise Invalid(f"The {ENROLMENT_TOKEN} in the secrets directory is not a fleet enrolment token "
                              "(senr1.…).") from None
        require(ENROLMENT_TOKEN in tokens, f"api.enrolment needs the fleet's enrolment token, from the hosted API's "
                f"administrator, as {ENROLMENT_TOKEN} in the secrets directory (mode 0600).")
    else:
        tokens.pop(ENROLMENT_TOKEN, None)
    if "reportChannel" in cfg["integrations"]["usage"]:
        require("proxy-management-key" in tokens, "Supply a proxy management key in the secrets directory.")
    if management_key_wanted(cfg) and "proxy-management-key" not in tokens:
        tokens["proxy-management-key"] = secrets.token_hex(32)
    if "proxy-management-key" in tokens:
        require(tokens["proxy-management-key"] != cfg["proxy"]["key"], "Use distinct proxy management and model client keys.")
        require(len(tokens["proxy-management-key"]) <= web.BCRYPT_BYTES or not web.management(cfg),
                f"A management site keeps the proxy management key as a bcrypt hash, which takes at most "
                f"{web.BCRYPT_BYTES} characters: supply a proxy-management-key of 20 to {web.BCRYPT_BYTES}.")
    medical = {} if prune else previous.get("medical", {}).copy()
    if cfg["medical"]:
        for path in (SENTRY_TOKEN, MEDICAL_IRC_PASSWORD):
            key = path[-1]
            if path in files:
                medical[key] = secret_text(files[path], f"medical/{key}")
            require(key in medical, f"Supply {key} in the medical secrets directory.")
        pattern(medical[SENTRY_TOKEN[-1]], r"[a-zA-Z0-9._~+/=-]{1,512}", "Sentry bearer token")
        irc_password(medical[MEDICAL_IRC_PASSWORD[-1]], cfg["irc"], "medical IRC password")
    active = {person["id"] for person in cfg["members"]}
    cloud = {agent: entries.copy() for agent, entries in previous.get("cloud", {}).items() if not prune or agent not in active}
    for parts, contents in files.items():
        if len(parts) == 3:
            cloud.setdefault(parts[0], {})[parts[2]] = base64.b64encode(contents).decode("ascii")
    extra = {"cloud": cloud, "tokens": tokens, "slack": slack_tokens, "medical": medical, "engineer": engineer}
    if provisioned:
        extra["provisionedLocalAccounts"] = sorted(provisioned)  # Add-only: pruning keeps it too.
    return extra


def passwd_entry(user):
    if not isinstance(user, str):
        return user
    try:
        return pwd.getpwnam(user)
    except (OSError, KeyError) as error:
        raise people.IdentityError(f"Cannot look up Linux user {user}: {error}") from error


def owner_ids(owner):
    """(UID, GID) to own a file as owner. A provisioned service account shares through its named group
    (people.ServiceAccount.gid), never its passwd primary GID."""
    if isinstance(owner, people.ServiceAccount):
        return owner.pw_uid, owner.gid
    current = passwd_entry(owner)
    return current.pw_uid, current.pw_gid


def group_id(group):
    if isinstance(group, int):
        return group
    try:
        return grp.getgrnam(group).gr_gid
    except (OSError, KeyError) as error:
        raise people.IdentityError(f"Cannot look up Linux group {group}: {error}") from error


def directory(path, mode, owner="root", group=None):
    if not path.exists():
        path.mkdir(mode=mode)
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode), f"Expected a directory at {path}.")
    uid, gid = owner_ids(owner)
    if group is not None:
        gid = group_id(group)
    if (info.st_uid, info.st_gid) != (uid, gid):
        os.chown(path, uid, gid, follow_symlinks=False)
    if stat.S_IMODE(info.st_mode) != mode:
        path.chmod(mode)


def account_matches(user, home, current):
    """Whether this Linux account still matches its fleet registration."""
    try:
        uid = str(people.registered_uid(STATE / "identity" / user))
    except FileNotFoundError:
        return False
    return installer_io.registration_matches(uid, home, current)


def officer_account(person):
    agent_id = person["id"]
    return f"ss-{agent_id}", STATE / "agents" / agent_id


def gateway_account(person=None):
    """The Linux user and home of the gateway serving a validated officer, or the shared gateway."""
    if person is not None and person["harness"]["type"] != "opencode":
        return officer_account(person)
    return GATEWAY, STATE / "gateway"


def engineer_account():
    return engineer_model.ENGINEER_USER, STATE / "engineer"


def account(user, home, mode=0o700, group=None, *, accounts=None):
    registry = STATE / "identity"
    accounts = accounts or people.Accounts()
    try:
        directory(registry, 0o700)
        try:
            current = accounts.by_name(user)
        except KeyError:
            run("useradd", "--system", "--user-group", "--no-create-home", "--home-dir", home,
                "--shell", "/usr/sbin/nologin", user)
            current = accounts.by_name(user)
            write(registry / user, f"{current.pw_uid}\n")
        require(account_matches(user, home, current) and accounts.binds(user, current.pw_uid),
                f"Linux user {user} is outside this fleet. Resolve the account collision.")
        # The fleet's named group (useradd --user-group), never the passwd primary GID, is the one it shares through.
        service = people.ServiceAccount(current, group_id(user))
        directory(home, mode, service, group)
    except Invalid as error:
        raise people.IdentityError(str(error)) from error
    except (OSError, KeyError, ValueError, subprocess.CalledProcessError) as error:
        raise people.IdentityError(f"Cannot verify or provision Linux user {user}: {error}") from error
    return service


def provision_selected_accounts(members, web_enabled, history_enabled):
    directory(STATE, 0o755)
    directory(STATE / "agents", 0o711)
    account(*gateway_account())
    for person in members:
        account(*officer_account(person))
    # Keep the session directory's group stable even when the viewer is off.
    account(VIEW, STATE / "view")
    if history_enabled:
        account(VIEW_READER, STATE / "view-reader")
    if web_enabled:
        account(web.USER, STATE / "web")
def provision_accounts(cfg, *, provision=None):
    """Create the shared and officer accounts, returning the firewall role map."""
    directory(STATE, 0o755)
    directory(STATE / "agents", 0o711)
    provision = provision or account
    def create(user, home):
        provision(user, home)
        return user

    gateway = create(*gateway_account())
    officers = {}
    for person in cfg["members"]:
        officers[person["id"]] = create(*officer_account(person))
    # Keep the session directory's group stable even when the viewer is off.
    view = create(VIEW, STATE / "view")
    return {"officers": officers, "gateway": gateway, "view": view,
            "history": create(VIEW_READER, STATE / "view-reader") if officer_history_enabled(cfg) else None,
            "web": create(web.USER, STATE / "web") if web.enabled(cfg) else None,
            "engineer": create(*engineer_account()) if cfg["engineer"] else None}


def serve_unit(name, description, command, user, after=(), env=None, user_paths=(), post_start=None,
               *, pre_start=None, oneshot=False, toolchain=True, credential=None, service_options=(), unit_options=(), umask="0077"):
    dependencies = " ".join(["network-online.target", FIREWALL, *after])
    lines = [
        "[Unit]", f"Description={description}", f"After={dependencies}", f"Requires={FIREWALL}",
        f"Wants={' '.join(['network-online.target', *after])}", *unit_options,
        "", "[Service]", "Type=oneshot" if oneshot else "Type=simple", f"User={user}",
        *([f"Environment=PATH={FLEET_PATH}"] if toolchain else []), "LogNamespace=subspace-fleet",
        f"UMask={umask}", "NoNewPrivileges=yes", "PrivateTmp=yes", "ProtectSystem=strict",
        # Agent homes live under /var/lib, so /home and /root can be hidden.
        "ProtectHome=yes", "PrivateDevices=yes", "ProtectProc=invisible", "CapabilityBoundingSet=",
        "ProtectKernelTunables=yes", "ProtectKernelModules=yes", "ProtectKernelLogs=yes",
        "ProtectControlGroups=yes", "ProtectClock=yes", "ProtectHostname=yes",
        "RestrictSUIDSGID=yes", "RestrictRealtime=yes", "LockPersonality=yes",
        "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK",
        *(f"ReadWritePaths={path}" for path in user_paths),
        *([] if oneshot else ["Restart=on-failure", "RestartSec=5s"]),
        *([f"ExecStartPre={pre_start}"] if pre_start else []),
        f"ExecStart={command}",
    ]
    defaults = TOOL_ENV if toolchain else {}
    for key, value in {**defaults, **(env or {})}.items():
        lines.append(f'Environment="{key}={value}"')
    if post_start:
        lines.append(f"ExecStartPost={post_start}")
    if credential:
        lines.append(f"LoadCredential={credential.name}:{credential}")
    lines.extend(service_options)
    if not oneshot:
        lines += ["", "[Install]", "WantedBy=multi-user.target", ""]
    else:
        lines.append("")
    unit = f"{PREFIX}{name}.service"
    write(SYSTEMD / unit, "\n".join(lines), 0o644)
    return unit


def save_settings(name, settings, user):
    path = ETC / f"{name}.json"
    write(path, json_text(settings), 0o640, user)
    return path


def policy_repositories(github_policy, key, repositories):
    """A githubPolicy list of owner/repository names, matched without case to configured repositories by ID."""
    names = github_policy.get(key, [])
    require(isinstance(names, list) and all(isinstance(name, str) for name in names),
            f"githubPolicy.{key} must be an array of GitHub owner/repository names.")
    wanted = {name.lower() for name in names}
    found = {repo_id: name for repo_id, repo in repositories.items()
             if (name := github_repository(repo["url"])) and name.lower() in wanted}
    require(wanted == {name.lower() for name in found.values()},
            f"githubPolicy.{key} must name configured GitHub repositories.")
    return found


def captain_merge_targets(github_policy, repositories):
    label = "githubPolicy.captainMergeTargets"
    targets = github_policy.get("captainMergeTargets", {})
    require(isinstance(targets, dict), f"{label} must map GitHub repositories to branch names.")
    names = policy_repositories({"captainMergeTargets": list(targets)}, "captainMergeTargets", repositories)
    branches = {name.lower(): string(branch, f"{label} branch", maximum=255) for name, branch in targets.items()}
    require(len(branches) == len(targets), f"{label} must name each repository once.")
    for branch in branches.values():
        result = subprocess.run(["/usr/bin/git", "check-ref-format", f"refs/heads/{branch}"], check=False,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        require(result.returncode == 0, f"{label} must name exact Git branches.")
    return {key: branches[repository.lower()] for key, repository in names.items()}


def peer_merge_authors(github_policy, repositories, merge_keys, applications):
    field = "peerMergeAuthors"
    label = f"githubPolicy.{field}"
    authors = github_policy.get(field, {})
    require(isinstance(authors, dict), f"{label} must map GitHub repositories to author lists.")
    names = policy_repositories({field: list(authors)}, field, repositories)
    by_name = {name.lower(): entries for name, entries in authors.items()}
    require(len(by_name) == len(authors), f"{label} must name each repository once.")
    require(names.keys() <= merge_keys, f"{label} may only name repositories enabled for captain merges.")
    local_apps = {app["botLogin"].removesuffix("[bot]").lower() for app in applications}
    local_ids = {app["botId"] for app in applications}
    for entries in by_name.values():
        require(isinstance(entries, list) and len(entries) <= 20, f"{label} must list at most 20 authors per repository.")
        slugs, ids = set(), set()
        for author in entries:
            fields(author, f"{label} author", "app botUserId", ("app", "botUserId"))
            slug, bot_id = author["app"], author["botUserId"]
            require(isinstance(slug, str) and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,99}", slug),
                    f"{label} app must be a lowercase GitHub App slug without [bot].")
            require(type(bot_id) is int and 0 < bot_id <= 2**53 - 1,
                    f"{label} botUserId must be a positive safe integer.")
            require(slug not in local_apps, f"{label} app must not name a local officer's GitHub App.")
            require(bot_id not in local_ids, f"{label} botUserId must not name a local officer's GitHub App.")
            require(slug not in slugs and bot_id not in ids, f"{label} app and botUserId must each be unique per repository.")
            slugs.add(slug)
            ids.add(bot_id)
    return {name: by_name[name.lower()] for name in sorted(set(names.values())) if by_name[name.lower()]}


def configure_git(person, user, home, prune, protected, workflow_repos=()):
    settings = {"user.name": person["name"]}
    git = person.get("git", {})
    if "email" in git:
        settings["user.email"] = git["email"]
    if "signingKey" in git:
        settings.update({"gpg.format": "ssh", "user.signingkey": git["signingKey"], "commit.gpgsign": "true"})
    app = person.get("githubApp")
    helper = "credential.https://github.com.helper"
    credential_command = f"!{APP}/lib/github_app.py credential"
    contents = (app or {}).get("contents", "write") if person["role"] != "rear_admiral" else "read"
    if app:
        settings.update({
            "user.name": app["botLogin"],
            "user.email": f"{app['botId']}+{app['botLogin']}@users.noreply.github.com",
            helper: credential_command,
            "credential.https://github.com.useHttpPath": "true",
        })
    key = app_key(ETC / "github-apps" / person["id"] / "github-app.pem") if app else None
    metadata = home / ".config/subspace/github-app.json"
    if app or metadata.is_file():
        policy = {"enabled": app is not None, "contents": contents, "protectedBranches": protected}
        if workflow_repos:
            # The credential helper adds Workflows write to push tokens for these repositories only.
            policy["workflowRepositories"] = list(workflow_repos)
        if signed_repos := person.get("signedPublicationRepos"):
            policy["signedPublicationRepositories"] = sorted(set(signed_repos.values()))
        if checkouts := person.get("mergeCheckouts"):
            policy["captainMergeCheckouts"] = {str(home / "workspace" / name): repo for name, repo in checkouts.items()}
        packet = {
            "metadata": app, "key": key, "prune": prune,
            "policy": policy,
        }
        subprocess.run(
            ["runuser", "-u", user, "--", str(APP / "lib/github_app.py"), "provision"],
            input=json_text(packet), text=True, check=True,
        )
    if not app:
        subprocess.run(
            ["runuser", "-u", user, "--", "git", "config", "--global", "--fixed-value", "--unset-all", helper, credential_command],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
        )
    for key, value in settings.items():
        result = subprocess.run(
            ["runuser", "-u", user, "--", "git", "config", "--global", "--get", key],
            capture_output=True, text=True,
        )
        if result.stdout.rstrip("\n") != value:
            run("git", "config", "--global", "--replace-all", "--", key, value, user=user)


def configure_github_officer_tools(cfg, source, homes):
    registry_path = ETC / "officer-github.json"
    wrapper_path = APP / "bin/subspace-github-officer"
    registry = {}
    repositories = officer_github_repositories(cfg)
    workflow_repos = {repository.lower() for repository in cfg.get("workflowRepositories", [])}
    for person in cfg["members"]:
        app = person.get("githubApp")
        if not app or not repositories:
            continue
        home = homes[person["id"]]
        repos = {}
        for key, repository in repositories.items():
            owner, name = repository.split("/")
            row = {"owner": owner, "name": name}
            if key in person.get("signedPublicationRepos", {}):
                row["crewCheckout"] = str(home / "workspace" / key)
                if repository.lower() in workflow_repos:
                    row["publishWorkflows"] = True
            if branch := person.get("mergeTargets", {}).get(key):
                row["mergeTarget"] = {"checkout": str(home / "workspace" / key), "base": branch}
            elif person.get("mergeCheckouts", {}).get(key) == f"{owner}/{name}":
                row["mergeCheckout"] = str(home / "workspace" / key)
            if ("mergeTarget" in row or "mergeCheckout" in row) and (authors := trusted_merge_authors(cfg, [key])):
                row["trustedRemoteAuthors"] = authors[key]
            repos[key] = row
        registry["ss-" + person["id"]] = {
            "home": str(home), "role": person["role"], "login": app["botLogin"],
            "contents": app.get("contents", "write") if person["role"] == "captain" else "read",
            "directPublication": person.get("directPublication", False),
            "protectedBranches": cfg.get("protectedBranches", []),
            "repos": repos,
        }
    if not registry:
        registry_path.unlink(missing_ok=True)
        wrapper_path.unlink(missing_ok=True)
        return
    write(registry_path, json_text(registry), 0o644)
    command = [*source.tool("github-officer.ts"),
               str(source.path / "scripts/github-local-app.ts")]
    write(wrapper_path, "#!/bin/sh\nSTARGATE_GITHUB_APP_CONFIG=" + shlex.quote(str(registry_path)) +
          ' exec ' + shlex.join(command) + ' "$@"\n', 0o755)


def github_officer_mcp_command(source):
    return ["/usr/bin/env", f"STARGATE_GITHUB_APP_CONFIG={ETC / 'officer-github.json'}",
            *source.tool("github-officer-mcp.ts"),
            str(source.path / "scripts/github-local-app.ts")]


def model_ref(family, model, effort=None):
    """OpenCode's provider/model reference, with #effort for a reasoning-effort variant."""
    return f"{PROVIDERS[family]}/{model}" + (f"#{effort}" if effort else "")


def parse_model_ref(text, label):
    """Resolve an OpenCode provider/model[#effort] called label through the same checks as an officer's model."""
    require(isinstance(text, str), f"Give the {label} as provider/model with an optional #effort.")
    provider, slash, selector = text.partition("/")
    model, variant, effort = selector.partition("#")
    family = next((family for family, candidate in PROVIDERS.items() if provider == candidate), None)
    require(slash and family, f"The {label} must name the {PROVIDERS['claude']} or {PROVIDERS['codex']} provider.")
    family, model, effort = model_choice("opencode", family, model, effort if variant else None, PROVIDER_HINTS, label)
    return {"family": family, "model": model, "effort": effort}


def harness_model(harness):
    """An officer's OpenCode model reference: its model and reasoning effort."""
    return model_ref(harness["family"], harness["model"], harness["effort"])


def session_model(harness):
    """An officer's model as an OpenCode session records it."""
    return {"providerID": PROVIDERS[harness["family"]], "id": harness["model"],
            **({"variant": harness["effort"]} if harness["effort"] else {})}


def model_provider(cfg, family, models):
    settings = {"baseURL": f"http://{LOOPBACK}:{cfg['proxy']['port']}/v1", "apiKey": f"{{env:{PROXY_KEY_ENV}}}"}
    if family == "claude":
        package = "@opencode/ai/providers/anthropic-compatible"
    else:
        package = "@opencode/ai/providers/openai-compatible/responses"
        settings.update(encoding="none", transport="http")
    catalogue = {model: {"name": model} for model in models}
    # An unrecognised custom model keeps its provider defaults.
    for model, entry in catalogue.items():
        if model in {"claude-fable-5-2", "claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-5",
                     "gpt-5.4", "gpt-6.2-sol", "gpt-6.3-astra"}:
            inputs = ["text", "image"]
            if (family, model) in OPENCODE_PDF_MODELS:
                inputs.append("pdf")
            entry["capabilities"] = {"input": inputs}
        if model in LONG_CONTEXT_MODELS:
            context, input_limit = LONG_CONTEXT_MODELS[model]
            entry["limit"] = {"context": context, "input": input_limit}
        if family == "codex" and model in CODEX_XHIGH_MODELS:
            entry["variants"] = [{"id": effort, "settings": {"reasoningEffort": effort}}
                                 for effort in (*EFFORTS["opencode", "codex"], "xhigh")]
    return {"name": f"Fleet model proxy, {family.title()} family", "package": package, "settings": settings,
            "models": catalogue}


def opencode_models(cfg, choice, catalogue):
    """An OpenCode model profile: the chosen model as a reference and a provider for each family's catalogue, which
    reads the proxy key from PROXY_KEY_ENV."""
    return {"model": harness_model(choice),
            "providers": {PROVIDERS[family]: model_provider(cfg, family, models) for family, models in catalogue.items()}}


# The Subspace API's MCP server, as the officer's harness names it, and the grant for its tools.
SUBSPACE_MCP = "subspace"
AGENT_HEADER = "X-Subspace-Agent"
SUBSPACE_MCP_GRANT = {"action": f"{SUBSPACE_MCP}_*", "resource": "*", "effect": "allow"}


def subspace_mcp_url(cfg):
    """The agent listener's MCP endpoint, when this fleet runs the API with one."""
    return (cfg.get("api") or {}).get("agentMcpUrl")


def enrolled(cfg):
    """Whether the fleet's officers reach the API through Stargate's signing proxy (api.enrolment)."""
    return bool((cfg.get("api") or {}).get("enrolment"))


def agent_socket(agent_id):
    return AGENT_SOCKETS / agent_id / "api.sock"


def officer_media_target(cfg, person):
    # The signing proxy selects the caller from its socket. Only the agent listener takes an actor header.
    return (["--socket", str(agent_socket(person["id"]))] if enrolled(cfg)
            else ["--endpoint", subspace_mcp_url(cfg), "--actor", person["account"]])


def officer_upload_command(cfg, source, person):
    return [*source.tool("officer-files.ts"), "--legacy-upload", "--rest", "--staging", "/tmp",
            *officer_media_target(cfg, person)]


def mockup_command(cfg, source, person):
    home = STATE / "agents" / person["id"]
    return [*source.tool(mockups.SCRIPT), "mcp", str(mockups.socket(person["id"])), str(mockups.staging(home))]


def officer_file_exports(person):
    return STATE / "file-exports" / person["id"]


def officer_publish_command(cfg, source, person):
    stage = STATE / "agents" / person["id"] / "outbox"
    command = [*source.tool("officer-files.ts"), "--rest", "--staging", str(stage),
               "--exports", str(officer_file_exports(person)), *officer_media_target(cfg, person)]
    if cfg["screenshots"]:
        command.extend(["--playwright", str(APP / "playwright/node_modules/playwright/index.mjs"),
                        "--browser-cache", str(APP / "browsers")])
    return command


def subspace_bridge(cfg, source, agent_id):
    """Stargate's stdio MCP bridge to an officer's signing-proxy socket, as a command line."""
    return [str(source.bun), str(source.entry), "subspace", "mcp", "--socket", str(agent_socket(agent_id))]


def subspace_request(cfg, source, agent_id):
    """Stargate's command for a REST call to the hosted API on an officer's socket, before the path."""
    return [str(source.bun), str(source.entry), "subspace", "request", "--socket",
            str(agent_socket(agent_id))]


# Every officer's stable command for REST calls to a hosted API, whatever Stargate's checkout is called, and its
# grant: Stargate's request command on the socket of the officer that runs it.
SUBSPACE_REQUEST = APP / "bin/subspace-request"
SUBSPACE_REQUEST_GRANT = {"action": "shell", "resource": "subspace-request *", "effect": "allow"}


def subspace_request_script(cfg, source):
    """SUBSPACE_REQUEST: the officer is the Linux user that runs it (ss-<id>), so crew, who run as their captain,
    act as the captain, as through its MCP server."""
    request = subspace_request(cfg, source, "$officer")
    briefing = []
    if (cfg.get("api") or {}).get("channelStatus"):
        # Same officer and socket as ordinary signed requests. The gateway applies the interval only at Starbase.
        briefing = [
            'if [ "${1:-}" = briefing ]; then',
            '    shift',
            f'    exec {" ".join(request[:3])} briefing --socket "$socket" "$@"',
            'fi',
        ]
    return "\n".join([
        "#!/bin/sh",
        "# Generated by the Subspace fleet installer. A REST call to the fleet's hosted Subspace API, signed as the",
        "# officer that runs it by Stargate's signing proxy:",
        "#   subspace-request [--method METHOD] [--input FILE] /api/v1/PATH",
        "set -eu",
        "user=$(id -un)",
        "officer=${user#ss-}",
        f'socket="{request[-1]}"',
        'if [ "$officer" = "$user" ] || [ ! -S "$socket" ]; then',
        '    echo "subspace-request: run it as a fleet officer; there is no signing-proxy socket at $socket." >&2',
        "    exit 2",
        "fi",
        *briefing,
        f'exec {" ".join(request[:-1])} "$socket" "$@"',
        "",
    ])


COMPOSITION = "src/config/composition.ts"
IRC_SCHEMA = "src/transports/irc/config.ts"
SCHEMA = "src/config/settings-schema.ts"
ASSIGNMENT_REQUESTS_MARKER = "assignmentRequests: Schema.optional"
MORNING_SUMMARY_MARKER = "morningSummary: Schema.optional"
MORNING_APP = "src/app/morning-summary.ts"


STARGATE_FEATURES = {
    "subspace_agents": Feature(SUBSPACE_AGENTS_FILE),
    "usage_guard": Feature(USAGE_GUARD_SOURCE),
    "usage_collector": Feature("src/backends/quota/collector-snapshot.ts"),
    "officer_model": Feature(IRC_SCHEMA, "officerModel: Schema.optional"),
    "engineer_probe": Feature(IRC_SCHEMA, "engineerProbe: Schema.optional"),
    "pr_close": Feature("scripts/github-officer.ts", '"pr-close": ['),
    # stargate#496: a captain merges only another captain's pull request (#497 then drops the approval check). It
    # only chooses the captain's merge instructions (render_fleet), never a requirement.
    "peer_merge": Feature("scripts/github-review.ts", "Ask a different registered captain to merge this PR"),
    # stargate#480: a captain may merge into a named target (captainMergeTargets); older releases ignore it. The
    # adapter moved to the plugin in #481. Like peer_merge, it only chooses the captain's instructions.
    "merge_target": Feature("plugins/opencode/github/local-app.ts", "mergeTarget: Schema.optionalKey",
                            ("scripts/github-local-app.ts",)),
    "peer_merge_authors": Feature("plugins/opencode/github/local-app.ts",
                                  "trustedRemoteAuthors: Schema.optionalKey", also=(
                                      ("plugins/opencode/github/local-app.ts", "policy.trustedRemoteAuthors ="),)),
    "fleet_api": Feature("src/**/api/v1/server.ts"),
    "engineer_status": Feature("src/**/api/v1/config.ts", "engineer: Schema.optional(Schema.Boolean)"),
    "pull_request_repositories": Feature("src/**/api/v1/config.ts", "pullRequestRepositories"),
    "assignment_requests": Feature(COMPOSITION, ASSIGNMENT_REQUESTS_MARKER),
    "ready_offer_parent": Feature(COMPOSITION, "readyOfferParentId: Schema.optional"),
    "morning_summary": Feature(COMPOSITION, MORNING_SUMMARY_MARKER),
    "summary_active": Feature(MORNING_APP, 'options.scope === "initiative"'),
    "summary_inactive": Feature(MORNING_APP, '"socketPath" in dispatch.api'),
    "irc_checkins": Feature("src/gateway/irc-timers.ts"),
    "crew_names_free": Feature("src/coordination/crew/team.ts", absent="Agent IDs must match assigned names"),
    "incident_monitoring": Feature(SCHEMA, "incidentMonitoringFields"),
    "fleet_chat": Feature("src/coordination/fleet/fleet-policy.ts", "permissionSource: Schema.optional"),
    "project_chat": Feature(SCHEMA, "projectChatAccess = settingsStruct"),
    "peer_messages": Feature("plugins/opencode/fleet/plugin.ts", "options.peerMessages"),
    "slack_participants": Feature("src/transports/slack/participants.ts", "isDecisionParticipant"),
    "slack_decision_relay": Feature("src/chat/questions/slack-decision-questions.ts", "STARGATE_SLACK_DECISION_RELAY_TOKEN"),
    "human_controlled": Feature("src/coordination/crew/team.ts", "export const HUMAN_CONTROLLED_CREW_VERSION = 1;",
                                also=(("src/coordination/crew/team.ts", "humanControlled:"),)),
    "crew_scheduling": Feature(COMPOSITION, "humanDirectedCaptains",
                               also=(("src/coordination/crew/team.ts", "scheduling: Schema.optional"),)),
    "decision_dms": Feature(COMPOSITION, "decisionOutcomeDms: Schema.optional", (SCHEMA,), (
        (SCHEMA, "settingsStruct({ socketPath: absolutePath })"), (IRC_SCHEMA, "decisionOutcomeSender: Schema.optional"),
        (COMPOSITION, ASSIGNMENT_REQUESTS_MARKER))),
    "signed_publication": Feature(f"{SIGNED_CREW_PLUGIN}/plugin.ts", "createSignedCrewPlugin", also=(
        (f"{SIGNED_CREW_PLUGIN}/package.json", "stargate-signed-github-publication"),
        (f"{SIGNED_CREW_PLUGIN}/local-app.ts", "createCrewAdapter"))),
    "channel_status": Feature(SCHEMA, "channelStatus: Schema.optional(subspaceAgentsChannelStatus)", also=(
        (SCHEMA, "statusRegistrations: Schema.optional("), ("src/app/cli.ts", 'briefing: ["socket", "input"]'),
        ("src/subspace/cli.ts", 'case "briefing":'), ("src/subspace/start.ts", "new BriefingOutbox("),
        ("src/subspace/briefing.ts", "workVersion: Schema.String"))),
    "channel_status_uuid": Feature("src/subspace/briefing.ts", "actor.fleetId !== this.options.fleet"),
    "independent_status_fleet": Feature("src/subspace/start.ts", "fleet: section.channelStatus.fleet", also=(
        ("src/subspace/briefing.ts", "this.options.fleet !== undefined"),
        ("src/subspace/briefing.ts", "actor.fleet !== this.options.fleet"),
        ("src/subspace/briefing.ts", "/fleets/${actor.fleetId}/channel-status"))),
}


def stargate_features(source, **options):
    """Feature evidence for STARGATE_FEATURES from the checkout's committed files (stargate_source.stargate_features),
    with the installer's shared Bun for a gateway installed before generation-owned binaries."""
    return stargate_source_tools.stargate_features(source, STARGATE_FEATURES, APP, **options)


def needs_assignment_requests(dispatch, *, signed):
    return (signed or dispatch.get("commentReplyWake") or not dispatch.get("readyOffers", True)
            or not dispatch.get("assignmentRequests", True) or bool(dispatch.get("readyOfferParentId")))


def decision_dms_supported(source, dispatch, *, signed):
    def enabled(dms):
        return {row.feature for row in dispatch_requirements({**dispatch, "decisionOutcomeDms": dms}, signed=signed)
                if row.enabled}

    return all(source.has(feature) for feature in enabled(True) - enabled(False))


class Requirement(NamedTuple):
    enabled: bool
    feature: str
    message: str
    remedy: str = "Choose a compatible stargate.ref in the fleet config."


def dispatch_requirements(dispatch, *, signed):
    summary = dispatch.get("morningSummary")
    summary_feature = ("morning_summary" if summary is False else "summary_active"
                       if dispatch.get("enabled") or dispatch.get("decisionOutcomeDms") else "summary_inactive")
    return (
        Requirement(bool(dispatch_enabled(dispatch) and needs_assignment_requests(dispatch, signed=signed)), "assignment_requests",
                    "Agent dispatch needs a Stargate revision with assignment requests.",
                    "Disable agent dispatch with --no-agent-dispatch in guided setup, or choose a compatible pin."),
        Requirement(bool(dispatch.get("enabled") and dispatch.get("readyOfferParentId")), "ready_offer_parent",
                    "Tracker-scoped Ready offers need a compatible Stargate revision."),
        Requirement("morningSummary" in dispatch, summary_feature,
                    "The morning summary setting needs a compatible Stargate revision."),
        Requirement(bool(dispatch.get("decisionOutcomeDms")), "decision_dms",
                    "Decision outcome DMs require a Stargate revision with signed dispatch and IRC decision DMs.",
                    "Disable decisionOutcomeDms, or pass --no-decision-outcome-dms in guided setup."),
    )


def channel_status_requirements(status, dispatch):
    fleet = status.get("fleet") if status else None
    by_id = bool(fleet and re.fullmatch(UUID, fleet))
    independent = status and (not dispatch_enabled(dispatch) or not fleet or by_id
                              or dispatch.get("fleet", fleet) != fleet)
    return (
        Requirement(bool(status), "channel_status", "Channel status needs a compatible Stargate revision.",
                    "Omit api.channelStatus or choose a compatible pin."),
        Requirement(by_id, "channel_status_uuid", "Channel status needs a Stargate revision supporting fleet UUIDs.",
                    "Use the registered fleet slug or choose a compatible pin."),
        Requirement(bool(independent), "independent_status_fleet", "Channel status needs a compatible Stargate revision.",
                    "Omit api.channelStatus or choose a compatible pin."),
    )


def stargate_requirements(cfg):
    dispatch = cfg.get("agentDispatch") or {}
    members = cfg.get("members", [])
    fleet_chat = cfg.get("irc", {}).get("permissionSource") == "subspace"
    crew_mismatches = [f"{person['id']} {worker['slot']}" for person in members for worker in person.get("crew", [])
                       if crew_id(worker["name"]) != worker["id"]]
    return (
        Requirement(bool((cfg.get("stargate") or {}).get("api")), "fleet_api",
                    "stargate.api needs a Stargate with its Fleet API.",
                    "Choose a Stargate revision that has it (v0.40.0 or later), or remove stargate.api."),
        Requirement(bool(enrolled(cfg)), "subspace_agents",
                    "api.enrolment needs a Stargate with its subspaceAgents section; this pin has not got it.",
                    f"Choose Stargate commit {SUBSPACE_AGENTS_COMMIT} or a compatible later revision."),
        *dispatch_requirements(dispatch, signed=dispatch.get("token") is None),
        Requirement(bool((cfg.get("usageGuard") or {}).get("enabled")), "usage_guard",
                    "Usage guard requires a newer Stargate.",
                    "Set usageGuard.enabled=false, or pass --no-usage-guard in guided setup."),
        Requirement(fleet_chat, "fleet_chat", "irc.permissionSource needs API-backed fleet chat permissions.",
                    "Select a Stargate revision with fleetPolicy.permissionSource support."),
        Requirement(bool(fleet_chat and cfg["integrations"]["teams"]), "project_chat",
                    "Select a Stargate revision with API-backed fleet chat permissions for Teams."),
        Requirement(bool(cfg.get("captainPeerMessages")), "peer_messages",
                    "Captain peer messages require a Stargate revision with peerMessages support.",
                    "Disable captainPeerMessages, or pass --no-captain-peer-messages in guided setup."),
        Requirement(any("participants" in p.get("slack", {}) for p in members), "slack_participants",
                    "Slack participants need a compatible Stargate revision."),
        Requirement(any("decisionRelay" in p.get("slack", {}) for p in members), "slack_decision_relay",
                    "The Slack decision relay needs a compatible Stargate revision."),
        Requirement(bool(cfg.get("incidentMonitoring")), "incident_monitoring",
                    "Incident monitoring requires a compatible Stargate revision.",
                    "Disable incidentMonitoring, or choose a compatible pin."),
        Requirement(bool(crew_mismatches), "crew_names_free",
                    "This Stargate crew plugin requires a crew member's name to match its ID.",
                    f"Affected crew: {', '.join(crew_mismatches)}. See crewIds in the installer README, 'Crew names'."),
        Requirement(any(p.get("humanControlled") for p in members), "human_controlled",
                    "humanControlled requires a compatible Stargate revision."),
        Requirement(any("scheduling" in w for p in members for w in p.get("crew", [])), "crew_scheduling",
                    "crewScheduling requires a compatible Stargate revision."),
        Requirement(any(p.get("signedPublicationRepos") for p in members), "signed_publication",
                    "Signed crew publication requires a compatible Stargate revision."),
        Requirement(bool(cfg.get("peerMergeAuthors")), "peer_merge_authors",
                    "githubPolicy.peerMergeAuthors needs a Stargate adapter with trustedRemoteAuthors support."),
        *channel_status_requirements((cfg.get("api") or {}).get("channelStatus"), dispatch),
    )


def require_stargate_features(cfg, source):
    for enabled, feature, message, remedy in stargate_requirements(cfg):
        if enabled:
            require(source.has(feature), f"{message} {remedy}")


def require_stargate_capabilities(cfg, source):
    require_stargate_features(cfg, source)
    require_officer_tool_sources(cfg, source)


def collects_usage(cfg, source):
    return (cfg["usageGuard"]["enabled"] and "reportChannel" not in cfg["integrations"]["usage"]
            and not web.management(cfg) and source.has("usage_collector"))


def subspace_agents_settings(cfg, gateway_home):
    """Stargate's subspaceAgents section for the gateway that runs as the gateway user: one entry per officer,
    named as the API registration names them (fleet_records.agent_name: its ID with plain names; the rear
    admiral by its name and a captain by its account with fleet-prefixed ones), with its ship, and each
    officer's socket."""
    officers = []
    for person in cfg["members"]:
        rear = person["role"] == "rear_admiral"
        status = {}
        if cfg["api"].get("channelStatus"):
            registrations = [person["id"]]
            if person.get("slack"):
                registrations.append(slack_bot_id(person["id"]))
            if rear:
                registrations.extend(f"fleet-stakeholder-{kind}" for kind in ("slack", "teams")
                                     if cfg["integrations"].get(kind))
            status["statusRegistrations"] = registrations
        officers.append({
            **status,
            "name": fleet_records.agent_name(cfg, person), "rank": "rearAdmiral" if rear else "captain",
            **({} if rear else {"ship": person["name"]}), "model": person["harness"]["model"],
            "ircNick": person["account"], "socketPath": str(agent_socket(person["id"])),
        })
    status = cfg["api"].get("channelStatus")
    return {
        "enabled": True, "api": {"baseUrl": cfg["api"]["origin"]},
        **({"channelStatus": status} if status else {}),
        "enrolment": {"tokenFile": str(gateway_home / ENROLMENT_TOKEN)}, "officers": officers,
    }


def run_directories():
    """The fleet's directory under /run and the gateways' launch records in it (fleet_sections.LAUNCH_RECORDS), made
    now and, through the one tmpfiles.d entry for RUN_ROOT, at every boot; each gateway's ExecStartPre only writes
    its own record there."""
    directory(fleet_sections.RUN_ROOT, 0o711)
    directory(fleet_sections.LAUNCH_RECORDS, 0o755)
    write(RUN_TMPFILES, f"d {fleet_sections.RUN_ROOT} 0711 root root -\nd {fleet_sections.LAUNCH_RECORDS} 0755 root "
          "root -\n", 0o644)


def agent_socket_directories(cfg, owners):
    """Each officer's socket directory: the gateway's, entered only by the officer's engine group (mode 2750),
    under parents that only root writes. Made now and, through tmpfiles.d, at every boot before the gateway."""
    lines = [f"d {AGENT_SOCKETS} 0711 root root -"]
    directory(AGENT_SOCKETS, 0o711)
    for person in cfg["members"]:
        path, group = agent_socket(person["id"]).parent, f"ss-{person['id']}"
        directory(path, 0o2750, owners.gateway, owners.officer(person["id"]).gid)
        lines.append(f"d {path} 2750 {GATEWAY} {group} -")
    write(AGENT_TMPFILES, "".join(f"{line}\n" for line in lines), 0o644)
    return [agent_socket(person["id"]).parent for person in cfg["members"]]


def liaison_permissions(cfg, person, *, pinned=False):
    """Allow evidence reads and signed briefing updates. Keep the shared worker coding profile separate."""
    harness = person["harness"]
    own = harness["operatorRulesFrom"]
    rules = harness["permissions"][:own]
    if pinned:
        # The crew plugin checks op as the resource. Ensure provisions a session without prompting it.
        rules.extend({"action": "stargate_crew", "resource": op, "effect": "allow"}
                     for op in ("roster", "inspect", "workspace", "status", "ensure"))
        # Human ships use the passive inbox. The gateway never prompts a session for delivery.
        rules.extend({"action": "stargate_mail", "resource": op, "effect": "allow"}
                     for op in ("inbox", "send"))
        rules.append({"action": "stargate_history", "resource": "*", "effect": "allow"})
    if officer_history_enabled(cfg):
        rules.append({"action": f"{agentsview.MCP}_*", "resource": "*", "effect": "allow"})
    if enrolled(cfg) and cfg["api"].get("channelStatus"):
        rules.extend({"action": "shell", "resource": command, "effect": "allow"}
                     for command in ("subspace-request briefing", "subspace-request briefing --input -"))
    if enrolled(cfg) and suco.enabled(cfg, person):
        rules.extend(suco.grants(suco.catalogue(cfg["sucoReads"])))
    if enrolled(cfg) or subspace_mcp_url(cfg):
        rules.extend({"action": f"{SUBSPACE_MCP}_subspace_{name}", "resource": "*", "effect": "allow"}
                     for name in ("whoami", "get_issue", "get_decision", "list_issues", "list_decisions",
                                  "list_comments", "list_issue_pull_requests", "list_issue_activity"))
    rules.extend({"action": "shell", "resource": f"subspace-github-officer {operation} *", "effect": "allow"}
                 for operation in github_officer_operations(cfg, person))
    return [*rules, *harness["permissions"][own:]]


def captain_peers(cfg, person):
    """The same peer list controls both message grants and the gateway's routing table."""
    return [peer for peer in cfg["members"] if peer["crew"] and peer["id"] != person["id"]
            and not peer.get("humanControlled")]


def harness_permissions(cfg, source, person, starter_grants=(), *, flint=False):
    """The officer's harness policy, plus the Subspace API's MCP tools when the agent listener or a hosted API is
    configured, and with a hosted API the officer's REST command (SUBSPACE_REQUEST).

    An operator rule that already names a subspace_ action (an allow, ask or deny) stands alone: the installer
    adds the MCP tools' grant only when the policy says nothing about them. The REST command's grant goes after
    the starter policy and before the operator's own rules (operatorRulesFrom): the last matching rule wins, so
    any operator rule that matches the command, such as a deny of `subspace-*`, decides.
    """
    if person.get("humanControlled"):
        return liaison_permissions(cfg, person)
    permissions = person["harness"]["permissions"]
    if permissions is None:
        return permissions
    commands = list(starter_grants)
    if nett_install.profile_for(cfg, person):
        commands.append({"action": f"{nett_install.MCP}_*", "resource": "*", "effect": "allow"})
    if mockups.enabled(cfg, person):
        staging = mockups.staging(STATE / "agents" / person["id"])
        commands.extend((
            {"action": f"{mockups.MCP}_*", "resource": "*", "effect": "allow"},
            {"action": "external_directory", "resource": f"{staging}/*", "effect": "allow"},
        ))
    if cfg.get("impeccable") and person["role"] == "captain":
        commands.append({"action": "shell", "resource": f"{mockups.IMPECCABLE_PATH}/scripts/impeccable context*",
                         "effect": "allow"})
    if flint:
        commands.extend((
            {"action": "flint_*", "resource": "*", "effect": "allow"},
            {"action": "shell", "resource": "flint-render *", "effect": "allow"},
        ))
    if cfg.get("captainPeerMessages") and person["crew"]:
        commands.extend({"action": "fleet_peer_message", "resource": peer["id"], "effect": "allow"}
                        for peer in captain_peers(cfg, person))
        if review := cfg.get("captainReviewPeers"):
            commands.extend({"action": "fleet_peer_message", "resource": account, "effect": "allow"}
                            for account in review["accounts"])
    if has_repository_refresh(cfg, person):
        commands.extend({"action": f"repo_refresh_{tool}", "resource": "*", "effect": "allow"}
                        for tool in ("refresh_origin", "read_origin_file"))
    if officer_history_enabled(cfg):
        commands.append({"action": f"{agentsview.MCP}_*", "resource": "*", "effect": "allow"})
    if enrolled(cfg):
        commands.append(SUBSPACE_REQUEST_GRANT)
        if suco.enabled(cfg, person):
            commands.extend(suco.grants(suco.catalogue(cfg["sucoReads"])))
    if crew_mapping.enabled(cfg, person):
        commands.extend({"action": "shell", "resource": command, "effect": "allow"}
                        for command in (crew_mapping.COMMAND, f"{crew_mapping.COMMAND} *"))
    if person["role"] == "rear_admiral":
        # The read-only status verb only: the rear admiral cannot read processes or other officers' files.
        commands.extend({"action": "shell", "resource": command, "effect": "allow"} for command in FLEET_JOB_STATUS)
    if operations := github_officer_operations(cfg, person, pr_close=source.has("pr_close")):
        commands.append({"action": "shell", "resource": "subspace-github-officer --help", "effect": "allow"})
        commands.extend({"action": "shell", "resource": f"subspace-github-officer {operation} *", "effect": "allow"}
                        for operation in operations)
        if person["role"] == "captain":
            commands.extend({"action": "shell", "resource": f"subspace-github gh pr {verb} *", "effect": "allow"}
                            for verb in ("comment", "review"))
        if person.get("delegatesCoding"):
            commands.extend({"action": "shell", "resource": f"subspace-github-officer {operation} *", "effect": "deny"}
                            for operation in ("push", "publish", "branch-create"))
    if person.get("mergeCheckouts"):
        # Commissioned captains may still use the original wrapper. It also requires the exact reviewed head.
        commands.append({"action": "shell", "resource": "subspace-github gh pr merge *", "effect": "allow"})
    granted = permissions
    if commands:
        own = person["harness"].get("operatorRulesFrom", 0)
        granted = [*permissions[:own], *commands, *permissions[own:]]
    if (subspace_mcp_url(cfg) or enrolled(cfg)) and not any(
            str(rule.get("action", "")).startswith(f"{SUBSPACE_MCP}_") for rule in permissions):
        granted = [*granted, SUBSPACE_MCP_GRANT]
    return granted


def irc_checkins(cfg, source):
    """Use the installed gateway capability. An older pin keeps its existing tool set."""
    return issue_dispatch_enabled(cfg) and source.has("irc_checkins")


def captain_permissions(cfg, source, person, *, flint=False):
    """The captain root's stored grants: its harness policy plus the crew tools when it hosts crew, and the
    dispatch answer tool when agent dispatch is on."""
    if person.get("humanControlled"):
        return liaison_permissions(cfg, person, pinned=True)
    if not person["crew"]:
        return harness_permissions(cfg, source, person, flint=flint)
    grants = list(CREW_EFFORT_GRANTS)
    if irc_checkins(cfg, source):
        grants.extend({"action": action, "resource": "irc", "effect": "allow"}
                      for action in ("stargate_timer", "fleet_timer"))
    permissions = harness_permissions(cfg, source, person, grants, flint=flint)
    return [*permissions, *CREW_GRANTS, *([DISPATCH_GRANT] if issue_dispatch_enabled(cfg) else [])]


def crew_options(cfg, person, home, engine_port, session_id, captain_directory=None):
    """Stargate crew plugin options: one worktree per repository per crew member, under the captain.

    The captain's directory is where its pinned root works: by default its workspace, which need not be a Git
    repository and lies outside every worktree; the first repository stays the default project either way.
    """
    repos = list(cfg["repositories"])

    def project(repo):
        return {"projectDirectory": str(home / "workspace" / repo),
                "worktrees": {worker["id"]: str(crew_worktree(home, worker, repo)) for worker in person["crew"]}}

    harness = person["harness"]
    default = project(repos[0])
    options = {
        "namespace": f"{cfg['slug']}-{person['id']}",
        "stateDirectory": str(home / ".local/stargate-crew"),
        "captainDirectory": str(captain_directory or default["projectDirectory"]),
        **default,
        "mesijCommand": str(MESIJ),
        "team": {
            "captain": {"id": person["id"], "agent": sessions.CAPTAIN_AGENT,
                        "model": harness_model(harness)},
            **({"humanControlled": True} if person.get("humanControlled") else {}),
            "historyScope": "team",
            "toolAccess": "curated",
            # The plugin reads crew history through this captain's own authenticated loopback engine.
            "historyAPI": {"url": f"http://{LOOPBACK}:{engine_port}",
                           "headersEnv": {"authorization": "OPENCODE_AUTHORIZATION"}},
            "modelProviders": sorted({PROVIDERS[harness["family"]], *(PROVIDERS[w["family"]] for w in person["crew"])}),
            "crew": [{
                "id": worker["id"], "name": worker["name"], "agent": worker["agent"],
                "model": model_ref(worker["family"], worker["model"]),
                # The role is not part of the crew's identity, so it carries the model family and slot.
                "role": f"Implementation and review ({crew_slot_label(worker)})",
                "permissionProfile": "coding",
                **({"scheduling": worker["scheduling"]} if "scheduling" in worker else {}),
            } for worker in person["crew"]],
        },
        "captainSessionID": session_id,
        "completionWake": person["completionWake"],
    }
    if cfg["usageGuard"]["enabled"]:
        options["usageGuardFile"] = str(usage_guard_file())
    if len(repos) > 1:
        options["projects"] = {repo: project(repo) for repo in repos[1:]}
    return options


def pinned_session(person, workspace, project=None):
    """A captain's confirmed root session, after checking it still fits the configured crew.

    The record is read whatever the requested roster: zero crew or no repositories must not drop a pin.
    workspace is the root's directory; project, for a captain with crew, the first repository's checkout,
    which Stargate's crew state names whether or not the root works there.
    """
    try:
        record = sessions.SessionRecord(SESSIONS, person["id"]).load()
        if not record or not record.get("confirmed"):
            return None
        sessions.check_roster(record, [worker["id"] for worker in person["crew"]])
        fixed = ("its first repository is fixed once its session is pinned, because Stargate's crew state names "
                 "that checkout. Restore the original first repository.")
        require(record.get("directory") == str(workspace), fixed)
        # Records from before the workspace root name no project: their root is the first repository.
        require(project is None or record.get("project", record.get("directory")) == str(project), fixed)
        return pattern(record.get("sessionID"), sessions.SESSION_ID.pattern, "pinned captain session ID")
    except (Invalid, sessions.SessionError) as error:
        raise Invalid(f"{officer_title(person)}: {error}") from None


def recorded_roots():
    """Each installed captain's session root mode, by captain ID, kept when a captain leaves the roster."""
    path = ETC / "session-roots.json"
    recorded = read_json(path) if os.access(path, os.R_OK) else {}
    require(isinstance(recorded, dict) and all(mode in ROOT_MODES for mode in recorded.values()),
            f"Invalid captain session root record {path}.")
    return recorded


def root_label(root, first):
    """How --dry-run and notices describe a captain's session root."""
    if root["mode"] == "workspace" or not first:
        return f"{root['path']}, the workspace above its repositories"
    return f"{root['path']}, its checkout of the first repository"


def captain_roots(cfg):
    """Where each captain's sessions start, checked before anything is installed: {captain ID: root}.

    Each root has "path", "mode" (workspace or repository) and "notice", a line for the operator or None.
    A pinned root never moves: Stargate's crew state and the gateway's backend name its directory, so a
    sessionRoot that asks for another is refused. An unpinned captain keeps the root it was installed with
    (recorded_roots; a checkout of the first repository from an installer without that record
    means it started there) unless its sessionRoot names another. A new captain starts in its workspace.
    """
    first = next(iter(cfg["repositories"]), None)
    recorded = recorded_roots()
    readable = os.access(SESSIONS, os.R_OK | os.X_OK)
    roots = {}
    for person in cfg["members"][1:]:
        agent_id = person["id"]
        workspace = STATE / "agents" / agent_id / "workspace"
        paths = {"workspace": workspace, "repository": workspace / first if first else workspace}
        configured = person.get("sessionRoot")
        record = None
        if readable:
            try:
                record = sessions.SessionRecord(SESSIONS, agent_id).load()
            except sessions.SessionError as error:
                raise Invalid(f"Captain {agent_id}: {error}") from None
        if record and record.get("confirmed"):
            pinned = Path(str(record.get("directory")))
            mode = "workspace" if pinned == workspace else "repository"
            require(configured in (None, mode),
                    f"Captain {agent_id}'s root session is pinned in {pinned}, but its sessionRoot is {configured}. "
                    "The installer never moves a pinned session: Stargate's crew state and the gateway name its "
                    f"directory. Remove sessionRoot or set it to {mode}, or give the crew to a new captain ID, "
                    "whose session starts in its workspace (see Captain sessions in the installer README).")
            root = {"path": pinned, "mode": mode, "pinned": True, "notice": None}
            if mode == "repository" and configured is None:
                root["notice"] = (
                    f"Captain {agent_id}'s root session is pinned in {pinned}, its checkout of the first repository, "
                    "and stays there: the installer never moves a pinned session, though new captains start in "
                    'their workspace. Set its sessionRoot to "repository" to keep it there without this notice; '
                    "see Captain sessions in the installer README to move it.")
            roots[agent_id] = root
            continue
        previous = recorded.get(agent_id)
        if previous is None and first and os.path.isdir(paths["repository"]):
            # Installed before the workspace root: its sessions started in the first repository's checkout.
            previous = "repository"
        mode = configured or previous or "workspace"
        root = {"path": paths[mode], "mode": mode, "pinned": False, "notice": None}
        if previous and paths[previous] != paths[mode]:
            root["notice"] = (f"Captain {agent_id} moves from {paths[previous]} to {root_label(root, first)}, as "
                              "its sessionRoot asks: its conversations start new sessions there, and earlier "
                              "sessions stay in its history.")
        elif mode == "repository" and configured is None and first:
            root["notice"] = (
                f"Captain {agent_id} keeps starting its sessions in {root_label(root, first)}, as installed; new "
                'captains start in their workspace. Set its sessionRoot to "workspace" to move it (its '
                'conversations then start new sessions), or to "repository" to keep it without this notice.')
        roots[agent_id] = root
    return roots


def session_root_lines(cfg):
    """--dry-run: where each captain's sessions will start, and any pinned or installed root that differs, after
    the rear admiral's pinned root when it has one."""
    first = next(iter(cfg["repositories"]), None)
    lines = rear_root_lines(cfg)
    for agent_id, root in captain_roots(cfg).items():
        lines.append(f"Captain {agent_id}'s root session is pinned in {root_label(root, first)}." if root["pinned"]
                     else f"Captain {agent_id}'s sessions will start in {root_label(root, first)}.")
        if root["notice"]:
            lines.append(root["notice"])
    if lines and os.geteuid() != 0 and STATE.exists():
        lines.append("Run the dry run as root to compare these with the sessions already pinned on this host.")
    return lines


def captain_pins(cfg, roots=None):
    """Each captain's pinned root session or None, checked before anything is installed."""
    roots = roots or captain_roots(cfg)
    first = next(iter(cfg["repositories"]), None)
    pins = {}
    for person in cfg["members"][1:]:
        workspace = STATE / "agents" / person["id"] / "workspace"
        project = workspace / first if first and person["crew"] else None
        pins[person["id"]] = pinned_session(person, roots[person["id"]]["path"], project)
    return pins


def pinned_directory(person):
    """The directory of an officer's confirmed root session, or None (also when this user cannot read the records)."""
    if not os.access(SESSIONS, os.R_OK | os.X_OK):
        return None
    try:
        record = sessions.SessionRecord(SESSIONS, person["id"]).load()
    except sessions.SessionError as error:
        raise Invalid(f"{officer_title(person)}: {error}") from None
    return Path(str(record.get("directory"))) if record and record.get("confirmed") else None


def rear_workspace(cfg):
    """The rear admiral's working directory: its reference checkout of the first repository, if any.

    Its own Slack bot pins its root even in a fleet without repositories, in its workspace. Like a captain's, a
    pinned root never moves, so it stays in the workspace when repositories are added (rear_root_lines says so).
    """
    rear = cfg["members"][0]
    workspace = STATE / "agents" / rear["id"] / "workspace"
    first = next(iter(cfg["repositories"]), None)
    if first and rear_root(cfg) and pinned_directory(rear) == workspace:
        return workspace
    return STATE / "references" / rear["id"] / first if first else workspace


def rear_root_lines(cfg):
    """--dry-run: where the rear admiral's root is or will be pinned, when agent dispatch or its own Slack bot pins
    it, and what that fixes."""
    if not rear_root(cfg):
        return []
    rear = cfg["members"][0]
    path = rear_workspace(cfg)
    first = next(iter(cfg["repositories"]), None)
    in_reference = path.parent.parent == STATE / "references"
    where = f"{path}, {'its reference checkout of the first repository' if in_reference else 'its workspace'}"
    if pinned_directory(rear):
        lines = [f"The rear admiral's root session is pinned in {where}."]
    else:
        reasons = [reason for reason, on in (("issue dispatch is on", issue_dispatch_enabled(cfg)),
                                             ("it has its own Slack bot", "slack" in rear)) if on]
        lines = [f"The rear admiral's root session will be pinned in {where}, because {' and '.join(reasons)}."]
    if in_reference:
        lines.append("Its first repository is then fixed, as a captain's is: the installer refuses a later change.")
    elif first:
        lines.append(f"It was pinned before the fleet had a repository and stays there, because the installer never "
                     f"moves a pinned session; its reference checkouts are under {STATE / 'references' / rear['id']}.")
    else:
        lines.append("It stays in the workspace when repositories are added: the installer never moves a pinned "
                     "session.")
    return lines


def rear_pin(cfg):
    """The rear admiral's pinned root session while agent dispatch is on or it has its own Slack bot, or None.

    Captains name it in their fleetControl target, which is how they recognise their rear admiral's offers.
    """
    if not rear_root(cfg):
        return None
    return pinned_session(cfg["members"][0], rear_workspace(cfg))


def fleet_socket(agent_id):
    return STATE / "fleet-control" / agent_id / "fleet.sock"


def fleet_control(cfg, person, pin, rear_session, gateway_home, pins=None):
    """Only a pinned captain may answer the rear admiral or message other pinned captains."""
    if person["role"] != "captain" or not person["crew"] or not pin:
        return None
    targets = []
    if issue_dispatch_enabled(cfg) and rear_session:
        rear = cfg["members"][0]
        targets.append({"id": rear["id"], "account": rear["account"], "role": "rear_admiral",
                        "channel": person["channel"], "sessionID": rear_session})
    if cfg.get("captainPeerMessages") and pins and not person.get("humanControlled"):
        targets.extend({"id": peer["id"], "account": peer["account"], "role": "captain",
                        "channel": peer["channel"], "sessionID": pins[peer["id"]]}
                       for peer in captain_peers(cfg, person) if pins.get(peer["id"]))
        # Stargate requires a session key on all targets. Peer messages use only the authenticated
        # account and channel. Never import another gateway's OpenCode session into local dispatch.
        if review := cfg.get("captainReviewPeers"):
            targets.extend({"id": account, "account": account, "role": "captain",
                            "channel": review["channel"], "sessionID": f"irc-peer-{account}"}
                           for account in review["accounts"])
    if not targets:
        return None
    return {"socketPath": str(fleet_socket(person["id"])),
            "statePath": str(gateway_home / "fleet-control" / "evidence.sqlite"), "targets": targets}


def ready_marker(agent_id):
    """Written once a captain's engine and gateway configuration carry its pin; the gateway unit waits for it."""
    return SESSIONS / f"{agent_id}.ready"


def withdraw_ready(pins):
    """Remove readiness markers of captains this render does not pin, before their configuration changes."""
    if not SESSIONS.is_dir():
        return
    for marker in SESSIONS.glob("*.ready"):
        if not pins.get(marker.name.removesuffix(".ready")):
            marker.unlink(missing_ok=True)


def publish_ready(pins):
    """Mark pinned captains ready, after their configuration is installed and flushed to disk."""
    pinned = {agent_id: session_id for agent_id, session_id in pins.items() if session_id}
    if not pinned:
        return
    os.sync()
    for agent_id, session_id in pinned.items():
        marker = ready_marker(agent_id)
        if not marker.is_file() or marker.is_symlink() or marker.read_text() != f"{session_id}\n":
            durable_file.write_durable(marker, f"{session_id}\n", 0o600)


def officer_tool_environment(cfg, person, home):
    """The environment an officer runs its tools in, and its crew with it (toolchains.officer_environment): its
    own mise data directory, the shared store as mise's system data directory, mise configuration trusted where
    it works (its workspace and its crew's worktrees; the rear admiral's reference checkouts), a private TMPDIR."""
    trusted = [home / "workspace", home / "worktrees"] if person["role"] == "captain" else \
        [home / "workspace", STATE / "references" / person["id"]]
    return toolchains.officer_environment(cfg["toolchains"], f"ss-{person['id']}", home, trusted)


def engine_password(seed, agent_id):
    return hmac.new(seed, agent_id.encode(), hashlib.sha256).hexdigest()


def render_engine(cfg, source, person, home, workspace, engine_port, seed, documents, session_id, fleet_tools=False,
                  limits=None, *, ownership):
    agent_id = person["id"]
    user = f"ss-{agent_id}"
    database_dir = STATE / "sessions" / agent_id
    directory(database_dir, 0o2750, *ownership)
    harness = person["harness"]
    # One provider per model family on this server: the captain's and its crew's.
    catalogue = {harness["family"]: [harness["model"]]}
    for worker in person["crew"]:
        models = catalogue.setdefault(worker["family"], [])
        if worker["model"] not in models:
            models.append(worker["model"])
    flint = documents.get("flint", False)
    permissions = harness_permissions(cfg, source, person, flint=flint)
    profile = opencode_models(cfg, harness, catalogue)
    engine = {"model": profile["model"], "permissions": permissions, "providers": profile["providers"]}
    if enrolled(cfg):
        # A hosted API: Stargate's stdio bridge to the officer's signing proxy, which signs as the officer with
        # its enrolled key. The engine holds no credential and names no agent.
        engine["mcp"] = {"servers": {SUBSPACE_MCP: {"type": "local", "command": subspace_bridge(cfg, source, agent_id)}}}
        if suco.enabled(cfg, person):
            engine["mcp"]["servers"][suco.MCP] = suco.server(source, SUBSPACE_REQUEST, suco.catalogue(cfg["sucoReads"]))
    elif mcp_url := subspace_mcp_url(cfg):
        # The Subspace API's agent listener: the officer, and the crew sessions on this server, act as the
        # officer's own agent record, named by its IRC account. The listener needs no token.
        engine["mcp"] = {"servers": {SUBSPACE_MCP: {
            "type": "remote", "url": mcp_url, "headers": {AGENT_HEADER: person["account"]},
        }}}
    if "mcp" in engine:
        engine["mcp"]["servers"]["subspace_files"] = {"type": "local", "command": officer_upload_command(cfg, source, person), "timeout": 95_000}
        engine["mcp"]["servers"]["subspace_publish"] = {"type": "local", "command": officer_publish_command(cfg, source, person), "timeout": 95_000}
    nett_paths = []
    if nett_profile := nett_install.profile_for(cfg, person):
        nett_paths.append(nett_install.session_dir(STATE, agent_id, nett_profile))
        engine.setdefault("mcp", {"servers": {}})["servers"][nett_install.MCP] = {
            "type": "local", "command": ["/usr/bin/python3", "-B", str(APP / "lib" / "nett_mcp.py"),
                                         str(nett_install.officer_settings(agent_id))],
        }
    if officer_history_enabled(cfg):
        engine.setdefault("mcp", {"servers": {}})["servers"][agentsview.MCP] = {
            "type": "local", "command": history_mcp(cfg),
        }
    if flint:
        engine.setdefault("mcp", {"servers": {}})["servers"]["flint"] = {
            "type": "local", "command": [str(screenshots.FLINT_MCP)],
        }
    if mockups.enabled(cfg, person):
        engine.setdefault("mcp", {"servers": {}})["servers"][mockups.MCP] = {
            "type": "local", "command": mockup_command(cfg, source, person),
            "timeout": 95_000 if mockups.cloudflare(cfg["mockupPreviews"]) else 35_000,
        }
    if has_repository_refresh(cfg, person):
        servers = engine.setdefault("mcp", {"servers": {}})["servers"]
        servers["repo_refresh"] = {"type": "local", "command": repository_refresh_command(source), "timeout": 110000}
    password = engine_password(seed, agent_id)
    header = "Basic " + base64.b64encode(f"opencode:{password}".encode()).decode()
    environment = {
        "OPENCODE_DB": str(database_dir / "opencode.db"),
        "OPENCODE_PASSWORD": password,
        PROXY_KEY_ENV: cfg["proxy"]["key"],
        "OPENCODE_DISABLE_AUTOUPDATE": "true",
        "OPENCODE_DISABLE_MODELS_FETCH": "true",
        "OPENCODE_DISABLE_TERMINAL_TITLE": "true",
        **officer_tool_environment(cfg, person, home),
    }
    auth_var = "ENGINE_" + agent_id.upper().replace("-", "_")
    backend = {"type": "opencode", "url": f"http://{LOOPBACK}:{engine_port}", "directory": str(workspace),
               "permissions": permissions, "headersEnv": {"authorization": auth_var}}
    if person["crew"]:
        # Crew sessions run on this server, as this captain's Linux user, each with its own native agent.
        environment["OPENCODE_AUTHORIZATION"] = header
        engine["default_agent"] = sessions.CAPTAIN_AGENT
        engine["agents"] = {sessions.CAPTAIN_AGENT: {"model": engine["model"], "mode": "primary"}}
        for worker in person["crew"]:
            engine["agents"][worker["agent"]] = {
                "model": model_ref(worker["family"], worker["model"]), "mode": "primary",
                "description": f"{worker['name']}, {person['name']}'s crew member ({crew_slot_label(worker)})",
                "system": documents["crew"][worker["id"]],
            }
        if session_id:
            crew_package = source.path
            if person.get("signedPublicationRepos"):
                crew_package /= SIGNED_CREW_PLUGIN
                environment["STARGATE_GITHUB_APP_CONFIG"] = str(ETC / "officer-github.json")
            engine["plugins"] = [{
                "package": str(crew_package),
                "options": crew_options(cfg, person, home, engine_port, session_id, workspace),
            }]
            if fleet_tools:
                options = {"socketPath": str(fleet_socket(agent_id))}
                if irc_checkins(cfg, source):
                    options["ircTimers"] = True
                if cfg.get("captainPeerMessages"):
                    options["peerMessages"] = True
                engine["plugins"].append({
                    "package": str(source.path / "src/fleet"),
                    "options": options,
                })
            backend["sessionID"] = session_id
        backend.update(agent=sessions.CAPTAIN_AGENT, permissions=captain_permissions(cfg, source, person, flint=flint),
                       enforcePermissions=True)
    elif person["role"] == "rear_admiral" and session_id:
        # Agent dispatch pins the rear admiral's IRC registration to one root, which captains name as their
        # rear admiral. Slack and Teams keep their own sessions (render passes them an unpinned copy).
        backend["sessionID"] = session_id
    environment["OPENCODE_CONFIG"] = str(save_settings(f"opencode-{agent_id}", engine, user))
    settings = save_settings(f"engine-{agent_id}", {
        "environment": environment, "port": engine_port, "directory": str(workspace), "slug": cfg["slug"],
    }, user)
    # The engine's tool environment is in its settings (runtime.py engine), not the unit's.
    unit = serve_unit(
        f"engine-{agent_id}", f"OpenCode engine {agent_id}",
        f"{APP}/lib/runtime.py engine {settings}", user, [f"{PREFIX}proxy.service"],
        user_paths=[home, database_dir, jobs_directory() / agent_id, *nett_paths] + ([officer_file_exports(person)]
                   if "subspace_publish" in engine.get("mcp", {}).get("servers", {}) else []),
        post_start=f"{APP}/lib/runtime.py share-database {settings}",
        toolchain=False,
        # The officer's memory and task limits (lib/memory.py); its crew run in this engine, within them. The
        # job ledger's group lets it read every officer's jobs.
        service_options=[JOB_LEDGER_READER, *(memory.unit_options(limits) if limits else ())],
    )
    return unit, backend, {auth_var: header}, database_dir


def memory_plan(cfg, total=None):
    """Each officer's memory and task limits for this VM (lib/memory.py), from its memory and the fleet's shape."""
    api = cfg["api"]
    # The API and its PostgreSQL run on this VM: memory.localApi, which subspace-setup sets whatever the API's
    # sign-in (its api block is there only with development sign-in), or an api block on this VM's loopback.
    api_here = cfg["memory"]["localApi"] or (bool(api) and not enrolled(cfg)
                                             and urlsplit(api["url"]).hostname in LOOPBACK_HOSTS)
    officers = [{"id": person["id"], "role": person["role"], "memory": person["memory"]} for person in cfg["members"]]
    return memory.plan(cfg["memory"], officers, memory.total_memory() if total is None else total,
                       api_here=api_here, irc_here=cfg["irc"]["mode"] == "local")


def officer_unit(cfg, person):
    """The unit an officer's work runs in: its OpenCode engine, or a Claude Agent SDK officer's own gateway."""
    if person["harness"]["type"] == "opencode":
        return f"{PREFIX}engine-{person['id']}.service"
    return gateway_unit(None if person["role"] == "rear_admiral" else person["id"])


def memory_lines(cfg, installed=False, managed=True):
    """The dry run's and the install summary's account of memory: each engine's limits and why, limits set by hand,
    and swap (left alone by an install with --no-systemd, which managed false says)."""
    result = memory_plan(cfg)
    officers = {person["id"]: officer_unit(cfg, person) for person in cfg["members"]}
    rear, gateways = cfg["members"][0], {}
    if rear["harness"]["type"] != "opencode":
        # A Claude Agent SDK rear admiral's work runs in the fleet's own gateway, which takes its limits; the OpenCode
        # officers, if any, share another, which has none (render's gateway groups).
        opencode = any(person["harness"]["type"] == "opencode" for person in cfg["members"])
        gateways = {"rear_gateway": officers[rear["id"]],
                    "shared_gateway": gateway_unit(shared=True) if opencode else None}
    return [*memory.plan_lines(result, **gateways), *memory.hand_made_lines(officers, result),
            *memory.swap_lines(cfg["memory"]["swap"], memory.swap_state(), result["total"], installed, managed)]


def claude_backend(cfg, source, person, workspace, documents):
    """A Claude Agent SDK officer's Stargate backend, with the Subspace API's MCP server when it has the agent
    listener."""
    harness = person["harness"]
    backend = {
        "type": "claude", "directory": str(workspace), "model": harness["model"], "allowedTools": harness["allowedTools"],
        **({"effort": harness["effort"]} if harness["effort"] else {}),
        "systemPrompt": documents["claudePrompt"],
        "provider": {"baseURL": f"http://{LOOPBACK}:{cfg['proxy']['port']}/v1", "apiKeyEnv": PROXY_KEY_ENV},
    }
    if enrolled(cfg):
        # The officer's own gateway process, as its own user, runs Stargate's bridge to its signing-proxy socket,
        # whose directory admits that user's group.
        command, *arguments = subspace_bridge(cfg, source, person["id"])
        backend["mcpServers"] = {SUBSPACE_MCP: {"type": "stdio", "command": command, "args": arguments}}
    elif mcp_url := subspace_mcp_url(cfg):
        # Stargate's Claude backend takes header values only from a helper command, and permits every
        # tool of a configured server itself (mcp__subspace); allowedTools holds built-in tools only.
        backend["mcpServers"] = {SUBSPACE_MCP: {
            "type": "http", "url": mcp_url,
            "headersHelper": f"{APP}/lib/runtime.py agent-header {person['account']}",
        }}
    if "mcpServers" in backend:
        command, *args = officer_upload_command(cfg, source, person)
        backend["mcpServers"]["subspace_files"] = {"type": "stdio", "command": command, "args": args}
        command, *args = officer_publish_command(cfg, source, person)
        backend["mcpServers"]["subspace_publish"] = {"type": "stdio", "command": command, "args": args}
    if officer_history_enabled(cfg):
        command, *args = history_mcp(cfg)
        backend.setdefault("mcpServers", {})[agentsview.MCP] = {
            "type": "stdio", "command": command, "args": args,
        }
    if mockups.enabled(cfg, person):
        command, *args = mockup_command(cfg, source, person)
        backend.setdefault("mcpServers", {})[mockups.MCP] = {"type": "stdio", "command": command, "args": args}
    if documents.get("flint"):
        backend.setdefault("mcpServers", {})["flint"] = {"type": "stdio", "command": str(screenshots.FLINT_MCP)}
    if person["role"] == "captain" and github_officer_operations(cfg, person):
        command, *args = github_officer_mcp_command(source)
        backend.setdefault("mcpServers", {})["github_officer"] = {"type": "stdio", "command": command, "args": args}
    if has_repository_refresh(cfg, person):
        command, *args = repository_refresh_command(source)
        backend.setdefault("mcpServers", {})["repo_refresh"] = {"type": "stdio", "command": command, "args": args}
    return backend


def irc_agent(cfg, person, backend):
    agent_id = person["id"]
    if cfg["irc"]["auth"] == "certificate":
        # SASL EXTERNAL: the gateway reads the officer's certificate and key; no password variable exists.
        return {
            "id": agent_id, "displayName": person["name"], "account": person["account"],
            "clientPemFile": str(irc_client_pem(agent_id)), "backend": backend,
        }, {}
    password_var = "IRC_" + agent_id.upper().replace("-", "_")
    return {
        "id": agent_id, "displayName": person["name"], "account": person["account"],
        "passwordEnv": password_var, "backend": backend,
    }, {password_var: cfg["passwords"][person["account"]]}


def check_sign_in(registration, server):
    """The pinned Stargate's rule per IRC account: exactly one of passwordEnv (SASL PLAIN) and clientPemFile
    (SASL EXTERNAL), and a client certificate only over TLS."""
    require(("passwordEnv" in registration) != ("clientPemFile" in registration),
            f"IRC account {registration['account']} needs exactly one of a password and a client certificate.")
    require("clientPemFile" not in registration or server["tls"],
            f"IRC account {registration['account']} signs in with a client certificate, which needs TLS.")


def irc_client_pem(agent_id):
    return IRC_CERTS / f"{agent_id}.pem"


def irc_fingerprint(bundle, label):
    """Check a client bundle as Stargate does and return the SHA-256 fingerprint of its first certificate, the
    lower-case hex form that Ergo's NickServ CERT ADD takes."""
    certificates = IRC_PEM_CERTIFICATE.findall(bundle)
    require(len(bundle.encode()) <= IRC_PEM_BYTES and certificates and IRC_PEM_KEY.search(bundle),
            f"{label} must hold a PEM certificate and its unencrypted private key, at most 64 KiB.")
    with tempfile.TemporaryDirectory() as work:
        path = Path(work) / "bundle.pem"
        path.write_text(bundle)
        path.chmod(0o600)
        try:
            # OpenSSL takes the first certificate as the leaf and checks that the key matches it, as Stargate does.
            ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT).load_cert_chain(path, password=lambda: b"")
            leaf = ssl.PEM_cert_to_DER_cert(certificates[0])
        except (ssl.SSLError, ValueError):
            raise Invalid(f"{label}: the first certificate does not match an unencrypted private key.") from None
    return hashlib.sha256(leaf).hexdigest()


def read_irc_bundle(path):
    """An installed bundle's text, or None when there is none. Reads only a regular file, never a link."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None
    except OSError:
        raise Invalid(f"Cannot read the IRC certificate bundle at {path}.") from None
    with os.fdopen(fd, "rb") as stream:
        require(stat.S_ISREG(os.fstat(fd).st_mode), f"Expected a regular file at {path}.")
        contents = stream.read(IRC_PEM_BYTES + 1)
    try:
        return contents.decode("ascii")
    except UnicodeError:
        raise Invalid(f"Expected a PEM certificate bundle at {path}.") from None


def irc_bundles(cfg, directory):
    """Bundles an operator supplies as <secrets-dir>/<officer-id>/irc-client.pem, checked, by officer ID."""
    found = {}
    if cfg["irc"]["auth"] != "certificate" or directory is None:
        return found
    try:
        with private_directory(directory) as root:
            for person in cfg["members"] if root is not None else ():
                with private_directory(person["id"], root) as agent:
                    if agent is not None:
                        found[person["id"]] = private_file(IRC_CLIENT_PEM, optional=True, dir_fd=agent)
    except ValueError as error:
        if isinstance(error, Invalid):
            raise
        raise Invalid(f"Cannot read an IRC certificate bundle in {directory}: {error} Supply owner-only regular "
                      f"{IRC_CLIENT_PEM} files (chmod 600) in private directories.") from None
    bundles = {}
    for agent_id, contents in found.items():
        if contents is None:
            continue
        label = str(Path(directory) / agent_id / IRC_CLIENT_PEM)
        try:
            bundles[agent_id] = contents.decode("ascii")
        except UnicodeError:
            raise Invalid(f"Expected a PEM certificate bundle at {label}.") from None
        irc_fingerprint(bundles[agent_id], label)
    return bundles


def new_irc_bundle(account):
    """A new P-256 key and self-signed certificate for an officer's IRC account, as one PEM bundle."""
    with tempfile.TemporaryDirectory() as work:
        key, certificate = Path(work) / "key.pem", Path(work) / "certificate.pem"
        subprocess.run(
            # A named curve: an OpenSSL that writes explicit curve parameters (LibreSSL) makes a certificate that
            # Go TLS servers such as Ergo refuse during the handshake.
            ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
             "-pkeyopt", "ec_param_enc:named_curve", "-nodes",
             "-sha256", "-days", "3650", "-subj", f"/CN={account}", "-keyout", key, "-out", certificate],
            check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        return certificate.read_text() + key.read_text()


def own_file(path, content, user, *, durable=False):
    """Atomically install a regular, user-owned file with mode 0600; with durable, its contents are synced before it
    is published (the caller syncs the directory), even when the file already matches, which an earlier writer may
    have left unsynced."""
    uid, gid = owner_ids(user)
    try:
        info = path.lstat()
    except FileNotFoundError:
        info = None
    if (not durable and info and stat.S_ISREG(info.st_mode) and (info.st_uid, info.st_gid) == (uid, gid)
            and stat.S_IMODE(info.st_mode) == 0o600):
        try:
            if private_file(path) == content.encode("ascii"):
                return
        except ValueError:
            pass  # Replace an invalid file with the installer-managed contents.
    mark_install_pending()
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False, encoding="ascii") as stream:
        temp = Path(stream.name)
        try:
            os.fchmod(stream.fileno(), 0o600)
            os.fchown(stream.fileno(), uid, gid)
            stream.write(content)
            if durable:
                stream.flush()
                os.fsync(stream.fileno())
            stream.close()
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


def effective_irc_bundles(cfg, supplied, *, generate_missing):
    """Resolve each identity once. Plans report missing bundles without generating them (generate_missing)."""
    if cfg["irc"]["auth"] != "certificate":
        return {}
    bundles = dict(supplied)
    for person in cfg["members"]:
        key = person["id"]
        path = irc_client_pem(key)
        if key in bundles:
            if generate_missing and (installed := read_irc_bundle(path)) and installed != bundles[key]:
                print(f"Replacing {key}'s IRC certificate {irc_fingerprint(installed, key)} with the supplied "
                      f"{irc_fingerprint(bundles[key], key)}. Bind the new fingerprint on the IRC server.")
            continue
        bundle = read_irc_bundle(path) if generate_missing or os.access(path, os.R_OK) else None
        if bundle is None and generate_missing:
            bundle = new_irc_bundle(person["account"])
        if bundle is not None:
            irc_fingerprint(bundle, key)
            bundles[key] = bundle
    return bundles


def irc_certificates(cfg, owners, bundles=None):
    """Give each officer's gateway user its resolved IRC certificate bundle (effective_irc_bundles): a prepared
    install's exact checked bundles, or for maintenance the installed ones, else new ones."""
    directory(IRC_CERTS, 0o711)
    for person in cfg["members"]:
        path = irc_client_pem(person["id"])
        bundle = bundles.get(person["id"]) if bundles is not None else read_irc_bundle(path)
        if bundle is None:
            bundle = new_irc_bundle(person["account"])
        irc_fingerprint(bundle, str(path))
        own_file(path, bundle, owners[gateway_account(person)[0]])


def irc_sign_in(cfg, bundles=None, installed=True):
    """What the operator needs to know about the officers' IRC sign-in, and each certificate's fingerprint.

    Never prints key material: only the SHA-256 fingerprints of the certificates.
    """
    irc = cfg["irc"]
    if irc["auth"] != "certificate":
        return ["Officers sign in to IRC with passwords (SASL PLAIN, irc.auth password)."]
    lines = ["Officers sign in to IRC with certificates (SASL EXTERNAL, irc.auth certificate). An officer can sign "
             f"in only once its fingerprint is bound to its account on {irc['host']}. Bind each one as an IRC "
             "operator with NickServ's accreg capability, as below, or signed in as the account itself, without "
             "the account name:"]
    for person in cfg["members"]:
        bundle = (bundles or {}).get(person["id"])
        source = "supplied"
        if bundle is None and os.access(irc_client_pem(person["id"]), os.R_OK):
            bundle, source = read_irc_bundle(irc_client_pem(person["id"])), "installed"
        if bundle is None:
            lines.append(f"  {person['account']}: a new certificate is generated on install; the install summary "
                         "prints its fingerprint.")
            continue
        fingerprint = irc_fingerprint(bundle, f"The IRC certificate of {person['id']}")
        note = "" if installed else f" ({source})"
        lines.append(f"  /msg NickServ CERT ADD {person['account']} {fingerprint}{note}")
    return lines


# Whose IRC identity the remote Fleet Audit check signs in as: by default the supplied bundle wins over the installed
# one; guided rename checks with the installed identity, as its new accounts are bound only later.
AUDIT_IDENTITIES = ("supplied", "installed")


def sign_in_endpoint(irc):
    """Compare a validated IRC section's server and sign-in method."""
    return irc["mode"], irc["host"], irc["port"], irc["auth"]


def installed_identity(cfg):
    """The installed rear admiral's validated config, for an audit check with its identity on the same server."""
    try:
        installed = validate(read_json(ETC / "fleet.json", private=True), read_json(ETC / "secrets.json", private=True),
                             check_files=False)
    except (OSError, ValueError, Invalid):
        raise Invalid("The installed fleet's IRC identity cannot be read for the Fleet Audit check.") from None
    require(sign_in_endpoint(installed["irc"]) == sign_in_endpoint(cfg["irc"])
            and installed["members"][0]["id"] == cfg["members"][0]["id"],
            "The installed rear admiral signs in to another IRC server or as another officer, so it cannot check "
            "this Fleet Audit channel.")
    return installed


@dataclass(frozen=True)
class AuditSigner:
    account: str
    password: str | None = None
    bundle: str | None = None


def audit_signer(cfg, bundles, installed):
    """Pick one rear-admiral identity, checking an installed identity against the prepared endpoint."""
    signer = installed_identity(cfg) if installed else cfg
    officer = signer["members"][0]
    account = officer["account"]
    if cfg["irc"]["auth"] == "password":
        return AuditSigner(account, password=signer["passwords"][account])
    pem = read_irc_bundle(irc_client_pem(officer["id"])) if installed else bundles.get(officer["id"])
    require(pem, "Bind the rear admiral's IRC certificate before enabling Fleet Audit.")
    return AuditSigner(account, bundle=pem)


def check_remote_audit(cfg, signer):
    """Read Fleet Audit's modes without joining it."""
    audit_probe(cfg, signer, irc_accounts.require_private_channel)


def require_audit_join(cfg, signer):
    """Prove that the proposed gateway nickname can sign in and join Fleet Audit."""
    audit_probe(cfg, signer, irc_accounts.require_channel_access, nickname=signer.account)


def audit_probe(cfg, signer, check, **options):
    irc = cfg["irc"]
    account = signer.account
    endpoint = irc["host"], irc["port"], irc.get("caFile"), irc["auditChannel"]
    try:
        if signer.password is not None:
            check(*endpoint, account=(account, signer.password), **options)
        else:
            with tempfile.NamedTemporaryFile(mode="w") as certificate:
                certificate.write(signer.bundle)
                certificate.flush()
                check(*endpoint, client_pem=certificate.name, **options)
    except irc_accounts.SignInRefused as error:
        raise Invalid(f"{account} does not sign in to {irc['host']}: {error}") from None
    except irc_accounts.JoinRefused as error:
        raise Invalid(f"{account} signs in to {irc['host']} but cannot join the Fleet Audit channel "
                      f"{irc['auditChannel']}: {error}. Grant that account access to it there.") from None
    except (irc_accounts.IrcError, OSError) as error:
        raise Invalid(f"Cannot verify the remote Fleet Audit channel: {error}. "
                      "Create the invite-only, secret channel before enabling mirroring.") from None


def opencode_options(cfg, source, person, registration):
    """The registration settings only an OpenCode backend can use, when the Stargate source supports each: the
    officer's model, and for the rear admiral of a fleet with the Chief Engineer, the Engineer's account that may ask
    for a live round trip (engineer_round_trip.py)."""
    if registration["backend"].get("type") != "opencode":
        return {}
    options = {}
    if source.has("officer_model"):
        harness = person["harness"]
        options["officerModel"] = {"model": model_ref(harness["family"], harness["model"]),
                                   **({"reasoningEffort": harness["effort"]} if harness["effort"] else {})}
    if person["role"] == "rear_admiral" and cfg["engineer"] and source.has("engineer_probe"):
        options["engineerProbe"] = {"account": cfg["engineer"]["account"]}
    return options


def irc_officer(cfg, source, person, registration):
    server = {key: cfg["irc"][key] for key in ("host", "port", "tls")}
    if "caFile" in cfg["irc"]:
        server["caFile"] = str(ETC / "irc-ca.pem")
    room = person["channel"]
    role = person["role"]
    channels = [room, *(name for name in cfg["irc"]["channels"] if name not in (room, cfg["irc"]["starbaseChannel"]))]
    candidates = [member for member in cfg["members"] if member["account"] != person["account"]]
    candidates.sort(key=lambda member: member["channel"] != room)
    peers = [member["account"] for member in candidates[:50]]
    medical = cfg["medical"]
    if medical and medical["target"] and medical["target"]["id"] == person["id"]:
        peers = [medical["account"], *peers[:49]]
    if role == "captain" and person["crew"] and not person.get("humanControlled") and (review := cfg.get("captainReviewPeers")):
        peers.extend(review["accounts"])
        channels.append(review["channel"])
    decision_sender = None
    if role == "captain" and (cfg["agentDispatch"] or {}).get("decisionOutcomeDms"):
        decision_sender = cfg["members"][0]["account"]
        if decision_sender not in peers:
            peers = [*peers[:49], decision_sender]
    managed = cfg["irc"].get("permissionSource") == "subspace"
    access = {"allCallWords": [], "channelRequests": "nick-mention",
              **({} if managed else {"peerCaptains": peers}),
              "humanWakeChannels": [{"channel": room, "replies": "all"}]}
    permissions = {"permissionSource": "subspace"} if managed else {
        "humanAccounts": cfg["irc"]["allowedAccounts"],
        "agentAccounts": sorted({person["account"], *peers}),
    }
    return {
        # Crew have no IRC registrations: their captain reaches them through Stargate's crew plugin.
        **registration, **opencode_options(cfg, source, person, registration),
        "server": server, "channels": channels, "access": access,
        # Direct messages are for people only: an agent answers one with a notice naming its first
        # channel, Starbase for the rear admiral and its ship for a captain, and starts no turn.
        "dmPolicy": "redirect",
        **({"audit": {"channel": cfg["irc"]["auditChannel"]}} if cfg["irc"]["auditChannel"] else {}),
        **({"decisionOutcomeSender": decision_sender} if decision_sender else {}),
        # Route by authenticated account in strict mode.
        "features": {"botMode": False},
        "fleetPolicy": {"role": role, **permissions, "assignedCheckout": registration["backend"]["directory"],
                        "capabilities": ["read_code"] if role == "rear_admiral" else ["read_code", "implement"]},
    }


def render_proxy(cfg, management_key, *, stage=None, provision=None):
    home = STATE / "proxy"
    current = (provision or account)(PROXY, home)
    proxy = cfg["proxy"]
    panel = web.management(cfg)
    options = {
        "server": {"host": LOOPBACK, "port": proxy["port"], "kv-store": {"disabled": True}},
        "oauth": {"auth-dir": str(home / "auth")},
        "access": {"api-keys": [proxy["key"]]},
        # The paired panel is CLIProxyAPI's own, served through the web server's management site.
        "management": {"allow-remote": False, "disable-control-panel": not panel},
        "routing": {"retry": {"request-retry": proxy["requestRetries"]}},
        "plugins": {"enabled": False},
    }
    if management_key is not None:
        # The paired panel can read this file back, so it then holds only the key's bcrypt form, which CLIProxyAPI
        # accepts as is (it cannot write its own hash back to the read-only file).
        hashed = ETC / web.MANAGEMENT_HASH
        options["management"]["secret-key"] = (
            web.management_hash(APP / "bin/caddy", hashed, management_key) if panel else management_key)
    if not panel:
        (ETC / web.MANAGEMENT_HASH).unlink(missing_ok=True)
    config_path = ETC / "proxy.json"
    if stage is None:
        save_settings("proxy", options, PROXY)
    else:
        write(stage / config_path.name, json_text(options), 0o640, PROXY)
    # CLIProxyAPI keeps the panel it downloads beside its config unless told otherwise; /etc is read-only to it.
    env = {"MANAGEMENT_STATIC_PATH": str(home / "static")} if panel else None
    unit = serve_unit("proxy", "CLIProxyAPI model proxy", f"{APP}/bin/cli-proxy-api --local-model --config {config_path}",
                      PROXY, user_paths=[home], env=env, service_options=memory.SHARED_OPTIONS)
    return unit, current.pw_uid


def usage_collector_units(cfg, source, management_key, stage, account):
    config = ETC / USAGE_COLLECTOR_CONFIG
    proxy = quota_proxy(cfg, ETC)
    own_file(stage / QUOTA_MANAGEMENT_KEY, management_key, account)
    own_file(stage / config.name, json_text({"usageCollector": {
        "enabled": True, "providers": list(USAGE_GUARD_MODELS),
        "proxy": proxy, "snapshotFile": str(USAGE_SNAPSHOT),
    }}), account)
    proxy_unit = f"{PREFIX}proxy.service"
    description = "Collect Stargate provider quota"
    serve_unit(
        USAGE_COLLECTOR, description, f"{source.bun} {source.entry} usage collect --config {config}",
        PROXY, oneshot=True, toolchain=False,
        unit_options=[f"After={proxy_unit}", f"Requisite={proxy_unit}", f"PartOf={proxy_unit}"],
        # The collector reads quota over HTTP. Hide the proxy's home before any OAuth files exist there.
        service_options=[f"RuntimeDirectory={USAGE_SNAPSHOT_DIR}", "RuntimeDirectoryMode=0755",
                         "RuntimeDirectoryPreserve=yes", "TimeoutStartSec=15s",
                         f"InaccessiblePaths={STATE / 'proxy'}"],
    )
    _, timer = USAGE_COLLECTOR_UNITS
    write(SYSTEMD / timer, "\n".join([
        "[Unit]", f"Description={description}", "",
        "[Timer]", "OnActiveSec=1s", "OnUnitActiveSec=1min", "AccuracySec=1s",
        "", "[Install]", "WantedBy=timers.target", "",
    ]), 0o644)
    return USAGE_COLLECTOR_UNITS


def usage_gateway_uid():
    """The primary gateway's user ID, which may own the guard's state directories, or None if it is not known."""
    try:
        return pwd.getpwnam(next(check.user for check in gateway_record() or () if check.primary)).pw_uid
    except (OSError, KeyError, StopIteration, Invalid):
        return None


def check_usage_collection():
    """The first quota reading after an install (usage_check.check), when the collector is installed: it only
    warns. The verb limits itself in time first (usage_check.limit_to)."""
    service = USAGE_COLLECTOR_UNITS[0]
    try:
        if service not in fleet_sections.decode_unit_list(UNITS.read_text())[0]:
            return True
    except (OSError, ValueError):
        return True
    state = usage_guard_file()
    return usage_check.check(collector=service, proxy=f"{PREFIX}proxy.service", snapshot=USAGE_SNAPSHOT,
                             state_file=state, directories=(*reversed(state.parent.parents), state.parent),
                             gateway_uid=usage_gateway_uid())


def activate_proxy():
    stage = ETC / "staged-proxy"
    proxy = stage / "proxy.json"
    if not proxy.exists():
        return
    # Once the cutover starts, restaging must not erase the obligation to finish it.
    cutover = stage / PROXY_CUTOVER
    write(cutover, "", pending=False, durable=True)
    installer_io.fsync_directory(stage)  # Covers a retry after the preceding rename but before its sync.
    installer_io.fsync_directory(ETC)  # The stage directory itself may be new.
    # Quiesce collection before changing the key. The installer restarts the proxy and timer together.
    service, timer = USAGE_COLLECTOR_UNITS
    require(stop_units([timer]) and stop_units([service]), "Could not stop the usage collector.")
    # Both collector files are durable before the live proxy config, and the marker goes only once the complete live
    # set, removals included, is durable (the directory sync after the proxy config).
    for name in USAGE_COLLECTOR_FILES:
        source = stage / name
        if source.exists():
            own_file(ETC / name, source.read_text(), PROXY, durable=True)
        else:
            (ETC / name).unlink(missing_ok=True)
    write(ETC / proxy.name, proxy.read_text(), 0o640, PROXY, durable=True)
    installer_io.fsync_directory(ETC)
    proxy.unlink()
    for name in USAGE_COLLECTOR_FILES:
        (stage / name).unlink(missing_ok=True)
    cutover.unlink()
    stage.rmdir()


def legacy_cutover():
    """Whether the live proxy config still holds an installer-generated snapshot key (ss., render), asked only once
    the collector's config is gone: a cutover main's earlier activate_proxy, which left no marker, stopped after
    removing the collector's files and before replacing the proxy config. Read without blocking (read_json)."""
    try:
        key = read_json(ETC / "proxy.json")["management"]["secret-key"]
    except (Invalid, KeyError, TypeError):
        return False
    return isinstance(key, str) and key.startswith("ss.")


def loopback_api(api):
    """Whether the api block's Subspace API is this VM's, on its usual loopback port."""
    parts = urlsplit((api or {}).get("url") or "")
    return parts.hostname in LOOPBACK_HOSTS and parts.port == SUBSPACE_API_PORT


def loopback_api_ports(api):
    """The loopback ports the api block's Subspace API endpoints name: url, agentUrl and agentMcpUrl."""
    ports = set()
    for parts in (urlsplit((api or {}).get(key) or "") for key in ("url", "agentUrl", "agentMcpUrl")):
        if parts.hostname in LOOPBACK_HOSTS:
            ports.add(parts.port or (443 if parts.scheme == "https" else 80))
    return ports


def stop_units(units):
    """Stop units now; whether each has stopped (inactive or failed) or is not installed."""
    subprocess.run(["systemctl", "stop", *units], check=False, capture_output=True)
    def state(unit, name):
        shown = subprocess.run(["systemctl", "show", "--property", name, "--value", unit], check=False,
                               capture_output=True, text=True)
        return shown.stdout.strip() if shown.returncode == 0 else None
    return all(state(unit, "LoadState") == "not-found" or state(unit, "ActiveState") in {"inactive", "failed"}
               for unit in units)


def engine_owner(officer):
    """An OpenCode engine's port owner, as refusals name it."""
    return f"officer {officer}'s OpenCode engine"


def engine_ports():
    """The OpenCode engines' allocated loopback ports by officer, when this run can read them."""
    path = STATE / ENGINE_PORTS
    return read_json(path) if os.access(path, os.R_OK) else {}


def management_key_wanted(cfg):
    """Whether CLIProxyAPI needs its management key: for the usage guard, quota reports or the paired panel."""
    return bool(cfg["usageGuard"]["enabled"] or "reportChannel" in cfg["integrations"]["usage"]
                or web.management(cfg))


def officer_history_enabled(cfg):
    view = cfg.get("agentsview", {})
    return view.get("enabled") and bool(view.get("readerUrl"))


def history_mcp(cfg):
    address = f"http://{LOOPBACK}:{cfg['agentsview']['historyPort']}"
    return [str(APP / "bin/agentsview"), "mcp", "--profile", "memory", "--server", address]


def render_view(cfg, session_roots, claude_roots, home):
    view = cfg["agentsview"]
    source = ETC / "agentsview.toml"
    content = (agentsview.source_config("opencode", session_roots)
               + agentsview.source_config("claude", claude_roots))
    write(source, content, 0o640, VIEW)
    run(APP / "lib/runtime.py", "view-config", source, home / "config.toml", user=VIEW)
    pg_environment = ETC / "agentsview-postgres.env"
    reader_environment = ETC / "agentsview-reader.env"
    reader_settings = ETC / "agentsview-reader.toml"
    options = []
    command = "serve"
    env = {"AGENTSVIEW_TELEMETRY_ENABLED": "0"}
    units = []
    if url := view.get("databaseUrl"):
        env["AGENTSVIEW_PG_SCHEMA"] = "agentsview"
        write(pg_environment, f"AGENTSVIEW_PG_URL={url}\n")
        write(reader_environment, f"AGENTSVIEW_PG_URL={view['readerUrl']}\n")
        options.append(f"EnvironmentFile={pg_environment}")
        command = "replica pg serve --push-watch" + (" --embed" if view.get("embed") else "")
    else:
        pg_environment.unlink(missing_ok=True)
        reader_environment.unlink(missing_ok=True)
        reader_settings.unlink(missing_ok=True)
    units.append(serve_unit(
        "view", "AgentsView session browser",
        f"{APP}/bin/agentsview {command} {agentsview.VIEW_FLAGS} --port {view['port']}",
        VIEW, env={**env, "AGENTSVIEW_DATA_DIR": str(home)}, user_paths=[home], service_options=options,
    ))
    if officer_history_enabled(cfg):
        read_home = STATE / "view-reader"
        # Reuse the embedding recipe while keeping the replica watcher and its credentials in the other unit.
        write(reader_settings, reader_config(home / "config.toml"), 0o640, VIEW_READER)
        units.append(serve_unit(
            "view-reader", "AgentsView read-only officer history",
            f"{APP}/lib/runtime.py history-read {view['historyPort']}",
            VIEW_READER, after=[units[0]], env={**env, "AGENTSVIEW_DATA_DIR": str(read_home)}, user_paths=[read_home],
            service_options=[f"EnvironmentFile={reader_environment}"],
            unit_options=["StartLimitIntervalSec=0"],
        ))
    return units


def claude_history_units(person, home, destination):
    agent_id = person["id"]
    name = f"view-source-{agent_id}"
    service = serve_unit(
        name, f"Collect Claude transcripts for {agent_id}",
        f"{APP}/lib/runtime.py mirror-claude {home} {destination}", f"ss-{agent_id}",
        user_paths=[destination], oneshot=True, toolchain=False,
    )
    timer = f"{PREFIX}{name}.timer"
    write(SYSTEMD / timer, "\n".join([
        "[Unit]", f"Description=Collect Claude transcripts for {agent_id}",
        "", "[Timer]", "OnBootSec=15s", "OnUnitInactiveSec=1min", "AccuracySec=5s", f"Unit={service}",
        "", "[Install]", "WantedBy=timers.target", "",
    ]), 0o644)
    return [service, timer]


def render_mockups(cfg, source, *, provision, owners):
    options = cfg["mockupPreviews"]
    if not options["enabled"]:
        mockups.TMPFILES.unlink(missing_ok=True)
        return []
    # The web server, whose account render() creates first, reads the published previews through the group.
    local = mockups.local(options)
    home = STATE / mockups.STORE
    publisher = provision(mockups.USER, home, 0o2750 if local else 0o700, owners[web.USER].gid if local else None)
    sockets = mockups.SOCKETS
    directory(sockets, 0o711)
    tmpfiles = [f"d {sockets} 0711 root root -"]  # run_directories() remakes their parent, RUN_ROOT.
    captains = [person["id"] for person in cfg["members"] if mockups.enabled(cfg, person)]
    private_sockets = []
    for captain in captains:
        path = mockups.socket(captain).parent
        group = f"ss-{captain}"
        directory(path, 0o2750, publisher, owners.officer(captain).gid)
        tmpfiles.append(f"d {path} 2750 {mockups.USER} {group} -")
        private_sockets.append(path)
    write(mockups.TMPFILES, "\n".join(tmpfiles) + "\n", 0o644)

    broker = [*source.tool(mockups.SCRIPT), "broker" if local else "broker-cloudflare",
              str(home), str(sockets), mockups.address(options) + "/"]
    credential = None
    if not local:
        credential = Path(options["cloudflareCredentialsFile"])
        broker.append(f"%d/{credential.name}")
    return [serve_unit(PREVIEW_PUBLISHER, "Stargate mockup publisher", " ".join([*broker, *captains]), mockups.USER,
                       user_paths=[home, *private_sockets], toolchain=False, umask="0027", credential=credential)]


def render_web(cfg, ports, seed, tokens, after, *, owners, sites=None):
    """The fleet's one web server (lib/web.py): previews, the officer code view and the operator's sites."""
    layout = web.Layout(ETC / "web", STATE / "web" / "caddy", STATE / mockups.STORE)
    caddy, adapted = layout.settings / "Caddyfile", layout.settings / "caddy.json"
    listeners = ETC / web.LISTENERS_FILE
    officer_sites, officer_network = ETC / "officer-code-sites.json", ETC / "officer-code-network.json"
    plan = None
    if web.enabled(cfg):
        officer = None
        if options := cfg["officerCode"]:
            routes = officer_code.roster(options, cfg["members"])
            blocks = officer_code.caddyfile(options, routes, ports, lambda officer: engine_password(seed, officer),
                                            web.tls(*(layout.settings / name for name in web.OFFICER_TLS)))
            officer = web.Officer(blocks, *web.officer_tls(options))
            write(officer_sites, json_text({options["fleetId"]: {"officer_code": routes}}), 0o644)
            write(officer_network, json_text({"operator_https": {route["url"]: options["address"]
                                                                 for route in routes.values()}}), 0o644)
        files = web.site_files(cfg["sites"], None, sites or ETC / web.SECRETS)
        plan = web.render(cfg, layout, officer, files, web.tokens(cfg["sites"], files),
                          tokens.get("proxy-management-key"), APP / "bin/caddy")
        web_account = owners[web.USER]
        directory(layout.storage, 0o700, web_account)
        for folder in (layout.settings, *(layout.settings / name for name in web.FOLDERS)):
            directory(folder, 0o750, group=web_account.gid)
        for name, content in plan.files.items():
            write(layout.settings / name, content, 0o640, web_account.gid)
        write(caddy, plan.caddyfile, 0o640, web_account.gid)
        write(adapted, json_text(plan.config), 0o640, web_account.gid)
        write(listeners, "".join(f"{line}\n" for line in plan.endpoints), 0o644)
    if not cfg["officerCode"]:
        officer_sites.unlink(missing_ok=True)
        officer_network.unlink(missing_ok=True)
    for folder in web.FOLDERS:
        for path in (layout.settings / folder).glob("*"):
            if f"{folder}/{path.name}" not in (plan.files if plan else {}):
                path.unlink()
    if not plan:
        for path in (caddy, adapted, listeners):
            path.unlink(missing_ok=True)
        return []
    capability = ("CapabilityBoundingSet=CAP_NET_BIND_SERVICE", "AmbientCapabilities=CAP_NET_BIND_SERVICE")
    return [serve_unit("web", "Caddy web server for previews, OfficerCode and operator sites",
                       f"{APP}/bin/caddy run --config {adapted}", web.USER, after, user_paths=[layout.storage],
                       toolchain=False, service_options=capability if plan.privileged else ())]


def agent_egress(values):
    require(isinstance(values, list) and all(isinstance(value, str) for value in values),
            "agentEgress must be an array of TCP destinations.")
    entries = []
    for value in values:
        if "/" in value:
            try:
                entries.append(network.cidr_endpoint(value))
            except ValueError as error:
                raise Invalid(f"Invalid agent egress destination. {error}") from None
            continue
        try:
            name, port = network.endpoint(value)
            entries.append((host(name, "agentEgress host"), port))
        except (Invalid, ValueError):
            raise Invalid("Invalid agent egress destination. Use HOST:PORT or [IPv6]:PORT.") from None
    return list(dict.fromkeys(entries))


@dataclass(frozen=True)
class FirewallUsers:
    officers: dict[str, str]
    gateway: str
    view: str
    web: str | None
    history: str | None
    engineer: str | None
    collector: str | None

def render_firewall(cfg, engines, hosts: people.HostPeople, operators, users: FirewallUsers):
    """Render the firewall from the same host identities already checked in network preflight."""
    bindings = hosts.identities.fleet
    officers = {officer: bindings[user] for officer, user in users.officers.items()}
    gateway_uid = bindings[users.gateway]
    clients = {*officers.values(), gateway_uid}
    native = [person for person in cfg["members"] if person["harness"]["type"] == "claude-sdk"]
    irc = cfg["irc"]
    try:
        allowed = {row for destination, port in cfg["agentEgress"] for row in network.destinations(destination, port)}
        if native and irc["mode"] == "remote":
            for person in native:
                allowed.update(network.destinations(irc["host"], irc["port"], officers[person["id"]]))
        rear = cfg["members"][0]
        if rear in native and cfg["integrations"]["teams"]:
            allowed.update(network.destinations("169.254.169.254", 80, officers[rear["id"]]))
        for person in cfg["members"]:
            if profile := nett_install.profile_for(cfg, person):
                host, port = nett_install.destination(profile)
                allowed.update(network.destinations(host, port, officers[person["id"]]))
        dns = network.resolvers()
    except OSError as error:
        raise Invalid(f"Could not resolve the officer network policy: {error}") from None
    engine_clients = {number: {officers[officer], gateway_uid} for officer, number in engines.items()}
    # The web server's own connections: its loopback targets, and its API origins on HTTPS as they resolve now.
    # Only an origin on this host needs the rule (others leave by another interface), so one that does not resolve
    # is reported and left out, not fatal.
    web_allowed = set()
    web_uid = bindings[users.web] if users.web else None
    if web_uid is not None:
        web_ports, origins = web.egress(cfg, engines)
        for number in web_ports & engine_clients.keys():
            engine_clients[number].add(web_uid)
        web_allowed = {row for number in web_ports for row in network.destinations(LOOPBACK, number)}
        for origin in sorted(origins):
            try:
                web_allowed.update(network.destinations(origin, 443))
            except OSError as error:
                print(f"subspace-fleet: {origin} did not resolve ({error}), so the web server may not reach it on this "
                      "host; run the installer again once it does.", file=sys.stderr)
    ports = {service: cfg[service]["port"] for service in ("dashboard", "proxy")}
    if cfg["agentsview"]["enabled"]:
        ports["agentsview"] = cfg["agentsview"]["port"]
    history_reader = None
    if users.history:
        ports["agentsview-history"] = cfg["agentsview"]["historyPort"]
        history_reader = bindings[users.history]
    if cfg["stargate"]["api"]:
        ports["stargate-api"] = cfg["stargate"]["api"]["port"]
    preview_clients = set()
    previews = cfg["mockupPreviews"]
    if mockups.local(previews):
        ports["previews"] = previews["port"]
        preview_clients = {officers[person["id"]] for person in cfg["members"] if mockups.enabled(cfg, person)}
        for uid in preview_clients:
            allowed.update(network.destinations(LOOPBACK, ports["previews"], uid))
    service_clients = {"previews": preview_clients} if preview_clients else {}
    proxy_clients = set(hosts.identities.proxies.values())
    if users.collector:
        proxy_clients.add(bindings[users.collector])
    if users.engineer:
        # Model repair: the Engineer reaches the proxy, and no other guarded service, as itself.
        proxy_clients.add(bindings[users.engineer])
    if proxy_clients:
        service_clients["proxy"] = proxy_clients
    # The web server reaches only the fleet services its sites name that this firewall guards.
    for service in web.services(cfg["sites"]):
        if service in ports:
            service_clients.setdefault(service, set()).add(web_uid)
    gateway_rules = None
    if local_gateway := cfg.get("loopbackGateway"):
        local_gateway_uid = hosts.gateway_passwd.pw_uid
        targets = {ports[service] for service in local_gateway["services"]}
        for service in local_gateway["services"]:
            service_clients.setdefault(service, set()).add(local_gateway_uid)
        aliases = {}
        for officer in local_gateway["officers"]:
            port = engines[officer]
            if alias := local_gateway["enginePorts"].get(officer):
                aliases[alias] = port
            else:
                engine_clients[port].add(local_gateway_uid)
                targets.add(port)
        gateway_rules = (local_gateway_uid, local_gateway["port"], targets, aliases, local_gateway["httpsEgress"])
    # A loopback site's listener is for its resolved overlay node's forwarding alone.
    loopback_sites = {(site["address"], site["port"]): {hosts.identities.overlays[site["overlayUser"]]}
                      for site in cfg["sites"] if "overlayUser" in site}
    config = ETC / "firewall.nft"
    write(config, network.rules(ports, operators, clients, bindings[users.view],
                                officers=officers.values(), dns=dns, allowed=allowed, clients=service_clients,
                                loopback_sites=loopback_sites, history_reader=history_reader,
                                web_uid=web_uid, web_allowed=web_allowed, engine_clients=engine_clients,
                                gateway=gateway_rules), 0o600)
    write(SYSTEMD / FIREWALL, "\n".join([
        "[Unit]", "Description=Subspace fleet local service firewall",
        "After=nftables.service",
        "", "[Service]", "Type=oneshot", "RemainAfterExit=yes",
        f"ExecStart=/usr/sbin/nft -f {config}",
        f"ExecReload=/usr/sbin/nft -f {config}",
        "", "[Install]", "WantedBy=multi-user.target", "",
    ]), 0o644)
    return FIREWALL


def install_toolchains(cfg, homes, update=False, *, restore=False):
    """Install the configured toolchains (ETC/toolchains.toml is written first), or with update, upgrade them within
    their configured versions. Shared tools: as root, explicit tool@version arguments, from /opt/subspace-fleet,
    into the shared store. Per-user tools: as each officer's user, the same way, from its home, into its own mise
    data directory. Neither runs mise in a checkout, so no repository's configuration is read. In a restore, a
    failure to install development tools does not prevent the fleet from starting."""
    tools = cfg["toolchains"]
    directory(TOOL_HOME, 0o755)
    directory(TOOL_HOME / "system-config", 0o755)

    def command(arguments):
        names = list(dict.fromkeys(argument.rsplit("@", 1)[0] for argument in arguments))
        return [str(toolchains.MISE), *(["upgrade", "--no-prune", *names] if update else ["install", *arguments])]

    def install(arguments, *, cwd, environment, user=None):
        argv = command(arguments)
        output = {}
        if restore:
            with step_limit(RESTORE_STEP_SECONDS):
                argv = limited(argv)
            output = {"stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
        if user is not None:
            # Start timeout *inside* runuser, so it can signal the officer's whole mise process group.
            argv = ["runuser", "-u", user, "--", *toolchains.clean_environment(user, cwd, environment), *argv]
        else:
            output["env"] = environment
        try:
            subprocess.run(argv, cwd=cwd, check=True, **output)
        except (OSError, subprocess.CalledProcessError):
            if not restore:
                raise
            which = "shared tools" if user is None else f"tools for {user}"
            print(f"subspace-fleet: warning: restore could not install {which} ({', '.join(arguments)}); "
                  "what is on disk stays until the next upgrade.", file=sys.stderr)

    if shared := toolchains.requests(tools, "shared"):
        previous = os.umask(0o022)
        environment = toolchains.root_environment(tools)
        try:
            install(shared, cwd=APP, environment=environment)
        except subprocess.CalledProcessError as error:
            raise Invalid(f"root's mise could not install the shared tools (it exited {error.returncode}; its messages "
                          "are above). Root's mise does not use the backends that run third-party code while they "
                          f"install ({environment['MISE_DISABLE_BACKENDS']}), so a tool that mise's registry installs "
                          "only that way, such as poetry or prettier, must be installed per officer: give it "
                          "\"install\": \"user\" in fleet.json's toolchains.") from None
        finally:
            os.umask(previous)
    if personal := toolchains.requests(tools, "user"):
        for person in cfg["members"]:
            home = homes[person["id"]]
            # The installer is not in the engine's private /tmp, so mise keeps the system's temporary directory.
            environment = {key: value for key, value in officer_tool_environment(cfg, person, home).items()
                           if key != "TMPDIR"}
            install(personal, cwd=home, environment=environment, user=f"ss-{person['id']}")


def toolchain_plan(cfg):
    """--dry-run: the toolchains this run installs and where, and what changes from the installed fleet.json."""
    officers = {f"ss-{person['id']}": STATE / "agents" / person["id"] for person in cfg["members"]}
    previous = None
    installed = ETC / "fleet.json"
    if os.access(installed, os.R_OK):
        try:
            saved = read_json(installed, private=True)
            previous = (toolchain_config(saved.get("toolchains", {})),
                        toolchains.package_config(saved.get("systemPackages", [])))
        except (Invalid, AttributeError):
            previous = None
    return toolchains.plan_lines(cfg["toolchains"], cfg["systemPackages"], officers, previous)


def build_health(cfg, mode):
    """Run only as each checkout owner. Keep the expensive repository check separate."""
    failures = []
    for person in cfg["members"]:
        if person["role"] != "captain":
            continue
        home = STATE / "agents" / person["id"]
        user = f"ss-{person['id']}"
        environment = officer_tool_environment(cfg, person, home)
        settings = cfg["maintenance"]
        args = []
        if mode == "cache":
            args.extend(["--gc", str(settings["mbxMinFreeGiB"])])
        else:
            if mode == "prepare":
                args.append("--apply")
            if "githubApp" in person:
                args.append("--guarded")
            for repo in settings.get("prekRepositories", []):
                args.extend(["--prek", str(home / "workspace" / repo)])
            for repo in cfg["repositories"]:
                args.append(str(home / "workspace" / repo))
                args.extend(str(crew_worktree(home, worker, repo)) for worker in person["crew"])
        command = ["/usr/bin/python3", str(APP / "lib/build_health.py"), *args]
        checks = [(command, "", None)]
        if mode == "verify":
            checks.extend(toolchains.default_checks(cfg["toolchains"]))
        # A shim should not download a missing default during verification.
        passed, report = toolchains.verify_repository(user, home, home, {**environment, "MISE_AUTO_INSTALL": "0"},
                                                      checks, 600 if mode == "cache" else 60)
        print(f"Build {mode} as {user}: " + (f"PASS ({len(checks)} checks)" if passed else f"FAIL ({report})"))
        if not passed:
            failures.append(user)
    return failures


def verify_toolchains():
    """Run each repository's basic check as a crew member would: as its captain's user, in a crew worktree (the
    checkout for a captain without crew), with the engine's tool environment. Each tool the repository's files
    name is asked its version where the file that names it is, and that version must meet what the file asks for
    (a tool that merely runs is not enough; one the system already provides, such as Python, passes when its
    version meets the request); then the repository's own check, if fleet.json gives one. Reports pass or fail
    per repository and never fails the install."""
    cfg = checked_config(ETC)
    captains = [person for person in cfg["members"] if person["role"] == "captain"]
    build_health(cfg, "verify")
    if not cfg["repositories"] or not captains:
        print("Toolchain check: no repositories or no captains, so nothing to check.")
        return
    captain = next((person for person in captains if person["crew"]), captains[0])
    home, user = STATE / "agents" / captain["id"], f"ss-{captain['id']}"
    environment = officer_tool_environment(cfg, captain, home)
    rear = cfg["members"][0]["id"]
    for repo_id in cfg["repositories"]:
        directory = crew_worktree(home, captain["crew"][0], repo_id) if captain["crew"] else home / "workspace" / repo_id
        # Which tools the repository names: read as data from the rear admiral's reference checkout.
        found = toolchains.detect({repo_id: STATE / "references" / rear / repo_id})
        checks, unchecked = toolchains.verification_checks(found, cfg["toolchains"],
                                                           cfg["repositoryChecks"].get(repo_id))
        if not directory.is_dir():
            passed, report = False, f"{directory} does not exist"
        elif not checks:
            passed, report = True, "no tool to check and no check configured"
        else:
            passed, report = toolchains.verify_repository(user, home, directory, environment, checks, 900)
        if unchecked:
            passed, report = False, f"{report}; named by its files but not in toolchains: {', '.join(unchecked)}"
        print(f"Toolchain check of {repo_id}, as {user} in {directory}: {'PASS' if passed else 'FAIL'} ({report}).")


def install_screenshots(cfg):
    """The base screenshot tools (lib/screenshots.py), as root, unless fleet.json turns them off. A problem is
    reported and never stops the install; the next run tries again, and the installer's screenshot check says
    whether a crew member can take one."""
    if not cfg["screenshots"]:
        return
    for problem in screenshots.install(screenshots.pins(), toolchains.root_environment(cfg["toolchains"])):
        print(f"WARNING: the screenshot tools are not complete: {problem}. The install carries on; the next run "
              "tries again.", file=sys.stderr)


def check_screenshots():
    """Verify page screenshots and Mermaid rendering as a captain with crew (else any captain, else the rear
    admiral) with its tool environment. Reports pass or fail and never fails the install."""
    cfg = checked_config(ETC)
    if not cfg["screenshots"]:
        print("Screenshot check: screenshots are off (\"screenshots\": false in fleet.json).")
        return
    captains = [person for person in cfg["members"] if person["role"] == "captain"]
    person = next((captain for captain in captains if captain["crew"]), captains[0] if captains else cfg["members"][0])
    home, user = STATE / "agents" / person["id"], f"ss-{person['id']}"
    passed, report = screenshots.check(user, home, officer_tool_environment(cfg, person, home))
    if passed:
        print(f"Screenshot check, as {user}: PASS ({report}).")
    else:
        print(f"WARNING: screenshot check, as {user}: FAIL ({report}). The install carries on. "
              "See the installer README, 'Screenshots'.")


def maintenance_units(cfg):
    settings = cfg["maintenance"]
    actions = {
        "mirrors": ("mirrorCalendar", "Refresh fleet repository mirrors"),
        "tools": ("toolsCalendar", "Update configured fleet development tools"),
        "cache": ("cacheCalendar", "Collect idle build caches below the free space threshold"),
        "prune": ("pruneCalendar", "Prune fleet logs and stale Git worktree records"),
    }
    if checkout := cfg.get("fleetCheckout"):
        settings = {**settings, "fleetCheckoutCalendar": checkout["calendar"]}
        actions["checkouts"] = ("fleetCheckoutCalendar", "Provision repositories for this fleet")
    timers = []
    for action, (key, description) in actions.items():
        if key not in settings or action == "mirrors" and not cfg["repositories"] or action == "tools" and not cfg["toolchains"]:
            continue
        calendar = settings[key]
        run("systemd-analyze", "calendar", "--", calendar, quiet=True)
        unit = f"{PREFIX}{action}"
        write(SYSTEMD / f"{unit}.service", "\n".join([
            "[Unit]", f"Description={description}", "After=network-online.target", "Wants=network-online.target",
            "", "[Service]", "Type=oneshot", "Nice=10", "UMask=0077",
            *(("TimeoutStartSec=30min",) if action == "checkouts" else ()),
            *((f"TimeoutStartSec={10 * len(cfg['members'])}min",) if action == "cache" else ()),
            f"ExecStart={APP}/lib/runtime.py maintenance {action}", "",
        ]), 0o644)
        timer = f"{unit}.timer"
        write(SYSTEMD / timer, "\n".join([
            "[Unit]", f"Description={description}", "", "[Timer]", f"OnCalendar={calendar}",
            "Persistent=false" if action == "checkouts" else "Persistent=true",
            "RandomizedDelaySec=5min", "", "[Install]", "WantedBy=timers.target", "",
        ]), 0o644)
        timers.extend((f"{unit}.service", timer))
    return timers


def readable_without_credentials(url):
    """Whether Git can list a repository's branches with no credentials, as the installer clones a public one."""
    environment = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_ASKPASS": "true", "SSH_ASKPASS": "true"}
    try:
        return subprocess.run(["git", "-c", "credential.helper=", "ls-remote", "--heads", "--", url], env=environment,
                              stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              timeout=30, check=False).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def unreadable_repositories(cfg):
    """Repositories the installer would clone as public that Git cannot read without credentials, such as
    private ones that fleet.json does not mark private. Those already installed are not checked again."""
    return [name for name in unverified_repositories(cfg)
            if not readable_without_credentials(cfg["repositories"][name]["url"])]


def unverified_repositories(cfg):
    """The repositories unreadable_repositories would probe, which an offline plan leaves to the real run."""
    path = ETC / "repository-sources.json"
    installed = read_json(path, private=True) if os.access(path, os.R_OK) else {}
    return [name for name, repo in cfg["repositories"].items() if not repo["private"] and installed.get(name) != repo]


def unreadable_message(names):
    return (f"Git cannot read {', '.join(names)} without credentials, so the installer cannot clone "
            f"{'it' if len(names) == 1 else 'them'} as public repositories. If they are private, install without "
            "them now (leave them out of repositories: subspace-setup --repositories with the others, or '' for "
            "none). Once the rear admiral and every captain have a GitHub App that can read them, add each "
            "officer's githubApp and key, and the repositories marked \"private\": true, and run the installer "
            "again (installer README, 'Add private repositories later'). Otherwise check the URLs.")


# The account type of CLIProxyAPI's that serves each family's models by their own IDs: Claude models through a
# Claude account, GPT models through a Codex (ChatGPT) account.
FAMILY_ACCOUNTS = {"claude": ("claude", "claude-"), "codex": ("codex", "gpt-")}
ACCOUNT_LOGINS = {"claude": "claude", "codex": "codex-device"}


def proxy_accounts():
    """The types of CLIProxyAPI's signed-in accounts (each auth file's type, as providers.sh lists them), or none
    before the first sign-in."""
    types = set()
    try:
        paths = sorted((STATE / "proxy" / "auth").glob("*.json"))
    except OSError:
        return types
    for path in paths:
        try:
            kind = json.loads(path.read_text()).get("type")
        except (OSError, ValueError, AttributeError):
            continue
        if isinstance(kind, str):
            types.add(kind)
    return types


def model_users(cfg):
    """(who, {family, model, effort}) for everything that calls the model proxy: each officer, by ID, and the Chief
    Engineer when it is on."""
    users = [(person["id"], person["harness"]) for person in cfg["members"]]
    return users + ([("the Chief Engineer", cfg["engineer"]["model"])] if cfg["engineer"] else [])


def needed_account(choice):
    """The account CLIProxyAPI needs for this model, or None for another provider."""
    kind, prefix = FAMILY_ACCOUNTS[choice["family"]]
    return kind if choice["model"].startswith(prefix) else None


def unserved_models(cfg, accounts):
    """Officers, and the Chief Engineer, whose Claude or GPT model no signed-in account serves, as (who, model,
    account type). Nothing is checked before the first sign-in, nor a model of another provider."""
    if not accounts:
        return []
    unserved = []
    for who, choice in model_users(cfg):
        if (kind := needed_account(choice)) is not None and kind not in accounts:
            unserved.append((who, choice["model"], kind))
    return unserved


def models_line(cfg):
    """The officers' and the Chief Engineer's models and efforts, and the account type CLIProxyAPI needs for them."""
    users = model_users(cfg)
    groups = {}
    for who, choice in users:
        groups.setdefault((choice["model"], choice["effort"]), []).append(who)
    kinds = sorted({kind for _, choice in users if (kind := needed_account(choice)) is not None})
    parts = [f"{memory.join(ids)} on {model}"
             + (f" at {effort} effort" if effort else " at the provider's default effort")
             for (model, effort), ids in groups.items()]
    need = f" The model proxy needs a {' and a '.join(kinds)} account for them." if kinds else ""
    return f"Models: {'; '.join(parts)}.{need}"


def captain_tools_line(cfg):
    """--dry-run: which captains code and which delegate coding to their crew (captainTools)."""
    liaisons = [p["id"] for p in cfg["members"][1:] if p.get("humanControlled")]
    note = f" Human-controlled crew (liaison only): {', '.join(liaisons)}." if liaisons else ""
    captains = [p for p in cfg["members"][1:] if not p.get("humanControlled")]
    if not captains:
        return note.strip() or None
    if cfg["captainTools"] == "standard":
        return "Captain tools: standard. Captains edit, commit and run builds and tests themselves." + note
    delegates = [person["id"] for person in captains if person.get("delegatesCoding")]
    solo = [person["id"] for person in captains if not person.get("delegatesCoding")]
    line = "Captain tools: delegate."
    if delegates:
        line += (f" {', '.join(delegates)} leave edits, commits and pushes to their crew: no edit tool, and a shell "
                 "that runs anything but the Git commands that change a checkout or publish it, and sed -i and perl -i.")
    if solo:
        line += (f" {', '.join(solo)} {'has no crew, so keeps' if len(solo) == 1 else 'have no crew, so keep'} "
                 "the standard policy.")
    return line + note


def policy_lines(cfg, source):
    """--dry-run: each OpenCode officer's tool policy against the one installed in its engine configuration: the
    rules this run adds (+) and removes (-), in policy order, since the last matching rule wins. Officers with
    the same changes share one entry."""

    def text(rule):
        return f"{rule['action']} {json.dumps(rule['resource'])} {rule['effect']}"

    changed, unchanged, new, unreadable = {}, [], [], []
    for person in cfg["members"]:
        if person["harness"]["type"] != "opencode":
            continue
        path = ETC / f"opencode-{person['id']}.json"
        policy = [text(rule) for rule in harness_permissions(cfg, source, person, flint=cfg["screenshots"])]
        if not path.exists():
            new.append(f"{person['id']} ({len(policy)} rules)")
            continue
        if not os.access(path, os.R_OK):
            unreadable.append(person["id"])
            continue
        try:
            installed = [text(rule) for rule in read_json(path).get("permissions", [])]
        except (Invalid, AttributeError, KeyError, TypeError):
            unreadable.append(person["id"])
            continue
        lines = []
        for tag, old_start, old_end, new_start, new_end in difflib.SequenceMatcher(
                None, installed, policy, autojunk=False).get_opcodes():
            if tag != "equal":
                lines += [f"  - {rule}" for rule in installed[old_start:old_end]]
                lines += [f"  + {rule}" for rule in policy[new_start:new_end]]
        if lines:
            changed.setdefault(tuple(lines), []).append(person["id"])
        else:
            unchanged.append(person["id"])
    output = []
    for lines, ids in changed.items():
        added = sum(line.startswith("  +") for line in lines)
        output.append(f"Tool policy of {', '.join(ids)} changes: {added} rules added and {len(lines) - added} removed "
                      "(OpenCode permissions; the last matching rule wins):")
        output.extend(lines)
    if unchanged:
        output.append(f"Tool policy unchanged: {', '.join(unchanged)}.")
    if new:
        output.append(f"Tool policy of officers with none installed yet: {', '.join(new)}.")
    if unreadable:
        output.append(f"Run the dry run as root to compare the tool policy of {', '.join(unreadable)} with the "
                      "installed one.")
    return output


def unserved_message(unserved, accounts):
    models = sorted({f"{model} ({kind} account)" for _, model, kind in unserved})
    model_label = "model" if len(models) == 1 else "models"
    officers = memory.join(officer for officer, _, _ in unserved)
    logins = " and ".join(sorted({ACCOUNT_LOGINS[kind] for _, _, kind in unserved}))
    return (f"The model proxy is signed in to {', '.join(sorted(accounts))} accounts only, which cannot serve "
            f"{memory.join(models)}, the {model_label} of {officers}. Sign it in to such an account (./install.sh providers login "
            f"{logins} from your computer, or sudo subspace-setup providers login {logins} on the VM) and run "
            "this again, or give them a model the signed-in accounts serve (subspace-setup --captain-model and "
            "--rear-admiral-model, harness or engineer.model in fleet.json; installer README, 'Officer models').")


def check_repository_reservations(repositories):
    """The installed repository ID reservations (repository-sources.json), each of a validated fleet's repositories
    checked against them: preflight, the prepared run's cutover and render share this one rule. A plan that cannot
    read them leaves the check to the real run."""
    path = ETC / "repository-sources.json"
    previous = read_json(path, private=True) if path.exists() and os.access(path, os.R_OK) else {}
    for name, repo in repositories.items():
        if repo["private"]:
            require(not (STATE / "repositories" / f"{name}.git").exists(),
                    "Previously shared repositories need a new ID for private access.")
        require(name not in previous or previous[name] == repo,
                "Repository URL and visibility are immutable for an installed ID.")
    return previous


def reconcile_workspaces(cfg, homes, refresh_only=False, *, pending=True, provision=None, offline=None):
    """With offline, a list, a restore's: nothing reads a repository's URL and nothing new is reserved
    (workspaces.prepare_workspaces), and each part left missing is appended to it."""
    if not cfg["repositories"]:
        return None
    cache = STATE / "repositories"
    (provision or account)(REPOS, cache, 0o711)
    directory(STATE / "references", 0o711)
    rear = cfg["members"][0]["id"]
    references = STATE / "references" / rear
    directory(references, 0o2750, REPOS, f"ss-{rear}")
    previous = check_repository_reservations(cfg["repositories"])
    if offline is not None:
        # A restore clones a repository only from its mirror on disk, which an earlier run reserved, and so
        # reserves nothing: the next install checks a new repository's readability before it clones it (the
        # maintenance timer does not).
        prepare_workspaces({name: repo for name, repo in cfg["repositories"].items() if name in previous},
                           cfg["members"], homes, cache, REPOS, references, APP / "lib/github_app.py",
                           refresh_only=refresh_only, offline=offline)
        offline.extend((name, "repository", None) for name in cfg["repositories"] if name not in previous)
        return references
    # Reserve the ID/visibility before any clones are written, including partial runs.
    write(ETC / "repository-sources.json", json_text({**previous, **cfg["repositories"]}), pending=pending)
    prepare_workspaces(cfg["repositories"], cfg["members"], homes, cache, REPOS, references,
                       APP / "lib/github_app.py", refresh_only=refresh_only)
    return references


# What a restore reports for each part reconcile_workspaces left, with a fixed reason: never a URL, a path from the
# checkout or Git's output, which the checkout's owner controls.
RESTORE_MISSING = {
    "repository": "skipped {repo}: never installed here; a restore clones nothing",
    "mirror": "skipped {repo}: its shared mirror is not on disk",
    "reference": "skipped {repo}: the rear admiral's reference checkout is not on disk",
    "checkout": "skipped {repo}: {who}'s checkout is not on disk",
    "crew": "skipped {repo}: crew member {who} has no worktree, and a new one needs a refresh",
    "reference problem": "left {repo}: the rear admiral's reference checkout has a problem and is left as it is",
    "checkout problem": "left {repo}: {who}'s checkout has a problem and is left as it is",
    "crew problem": "left {repo}: crew member {who}'s worktree has a problem and is left as it is",
    "crew blocked": "skipped {repo}: crew member {who}'s worktree, as its officer's checkout has a problem",
    "out of time": "skipped {repo}: {who}'s steps, as an earlier step for the same officer ran out of time",
}


def restore_workspaces(cfg, homes, provision, roots, rear_directory, *, report):
    """render_fleet's workspaces in a restore: offline and reported. With report False, commission's render after
    the install's own, they are not visited again: nothing new can come of it offline, and so one officer's time
    limits are spent once a run."""
    if not report:
        return
    missing = []
    reconcile_workspaces(cfg, homes, provision=provision, offline=missing)
    report_restore(cfg, roots, rear_directory, homes, missing)


def report_restore(cfg, roots, rear_directory, homes, missing):
    """A restore's report of what reconcile_workspaces left as it was on disk, and of each officer that cannot start
    without it: one whose working directory is missing, or a crew member without its worktree."""
    print("subspace-fleet: this restore refreshed no repository: what is on disk stays. The maintenance timer, "
          "where it is configured, later refreshes only the mirrors and reference checkouts.")
    for repo, part, who in missing:
        print(f"subspace-fleet: restore {RESTORE_MISSING[part].format(repo=repo, who=who)}.")
    rear = cfg["members"][0]
    directories = {rear["id"]: rear_directory, **{agent_id: root["path"] for agent_id, root in roots.items()}}
    for person in cfg["members"]:
        directory = directories[person["id"]]
        if not directory.is_dir():
            print(f"subspace-fleet: restore: {person['id']} cannot start: its working directory {directory} is not "
                  "on disk.")
        for worker in person.get("crew", ()):
            absent = [repo for repo in cfg["repositories"]
                      if not crew_worktree(homes[person["id"]], worker, repo).is_dir()]
            if absent:
                print(f"subspace-fleet: restore: {person['id']}'s crew member {worker['id']} cannot start in "
                      f"{', '.join(absent)}: no worktree on disk.")


def restart_record():
    """The planned restart still to finish (lib/fleet_restart.py). No gateway starts while this file exists, unless
    restart_permit() does too."""
    return STATE / "restart.json"


def restart_permit():
    """Lets the gateways start while a planned restart checks them. A boot clears it, but not the record."""
    return fleet_sections.RUN_ROOT / "restart-permit"


def resume_unit():
    """After a boot, finish the planned reboot or restart that left a record. systemd skips the unit without one."""
    write(SYSTEMD / fleet_sections.RESUME_UNIT, "\n".join([
        "[Unit]", "Description=Finish a planned fleet restart", "After=network-online.target",
        "Wants=network-online.target", f"ConditionPathExists={restart_record()}", "",
        "[Service]", "Type=oneshot", "UMask=0077", "TimeoutStartSec=45min",
        f"ExecStart={APP}/lib/fleetctl.py resume --wait 30", "",
        "[Install]", "WantedBy=multi-user.target", "",
    ]), 0o644)
    return fleet_sections.RESUME_UNIT


def auxiliary_ships(cfg):
    """The ships the Fleet API may report besides the captains': the stakeholder and officers' chat bots."""
    return {*(f"fleet-stakeholder-{transport}" for transport in ("slack", "teams") if cfg["integrations"][transport]),
            *(slack_bot_id(person["id"]) for person in cfg["members"] if person.get("slack"))}


def provision_fleet_checkouts(config, secrets_snapshot, cfg, homes):
    from http.client import HTTPException
    import sqlite3
    from urllib.error import HTTPError, URLError
    from urllib.request import Request, urlopen

    if not cfg["fleetCheckout"]:
        return
    if (STATE / "pending").exists():
        print("Fleet checkout waits for the current installer changes to be applied.")
        return
    if restart_record().exists():
        print("Fleet checkout waits for the unfinished fleet restart.")
        return
    receipt = STATE / "pending-fleet-checkouts"
    rejected = ETC / "fleet-checkouts-rejected.json"
    rear, *captains = cfg["members"]
    user = f"ss-{rear['id']}"
    ships = [person["id"] for person in captains]
    auxiliary = auxiliary_ships(cfg)
    registry = ETC / "fleet-checkouts.json"
    active = read_json(registry, private=True) if registry.exists() else []
    progress = (read_json(receipt, private=True) if receipt.exists() else
                {"previous": active, "phase": "staging", "staged": active})
    recovering = progress["phase"] == "activating"
    previous = progress["previous"]
    saved = progress["staged"]
    sources = ETC / "repository-sources.json"
    reservations = read_json(sources, private=True) if sources.exists() else {}

    source = stargate_features(applied_stargate())
    request = ["runuser", "-u", user, "--", *subspace_request(cfg, source, rear["id"])]

    def report(outcome, summary, repository=None):
        fleet_checkout.report_activity(request, outcome, summary, repository)

    events = []

    def desired(*, defer_failure=False):
        try:
            response = subprocess.run(
                [*request, "/api/v1/fleet-checkouts"], capture_output=True, text=True, timeout=30, check=True,
            )
            return json.loads(response.stdout)["repositories"]
        except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
            event = ("failed", "The fleet could not read its checkout list from Subspace.", None)
            if defer_failure:
                events.append(event)
            else:
                report(*event)
            raise Invalid("The Subspace API fleet checkout list could not be read.") from error

    def private(repo):
        from workspaces import private_credentials

        headers = {"Accept": "application/vnd.github+json", "User-Agent": "Subspace-Fleet"}
        endpoint = f"https://api.github.com/repos/{github_repository_key(repo)}"

        def metadata():
            with urlopen(Request(endpoint, headers=headers), timeout=10) as response:
                return json.load(response)

        try:
            try:
                record = metadata()
            except HTTPError as error:
                if error.code not in {403, 404} or not rear.get("githubApp"):
                    raise
                credentials = private_credentials(APP / "lib/github_app.py", repo, user, timeout=18)
                headers["Authorization"] = f"Bearer {credentials['SUBSPACE_GIT_TOKEN']}"
                record = metadata()
            require(type(record.get("private")) is bool, "GitHub did not return repository visibility.")
            return record["private"]
        except (HTTPError, URLError) as error:
            raise Invalid("GitHub repository visibility is unavailable.") from error

    stargate = source.path
    drain = fleet_checkout.drain_source(stargate)
    port = cfg["stargate"]["api"]["port"]
    # The installer uses the same maintenance lock. Capture the applied registration
    # keys before rendering. An interrupted activation can only reuse the original
    # key set if it still matches the current gateway configuration.
    active_irc = fleet_checkout.active_irc_keys(source.bun, stargate, ETC / "gateway.json", GATEWAY)
    if active_irc is None:
        print("Fleet checkout could not identify the current IRC registrations. Saved replies will count as active work.")
    elif recovering and (progress["signature"]["stargateRef"] != cfg["stargate"]["ref"]
                         or progress.get("ircKeys") != sorted(active_irc)):
        print("Fleet checkout recovery could not confirm the original IRC registrations.")
        active_irc = None

    def observe():
        return fleet_checkout.observe(port, STATE / "gateway/data/api-token", ships)

    def services_idle(recovering=False):
        def active(unit):
            return subprocess.run(["systemctl", "is-active", "--quiet", unit], check=False).returncode == 0

        try:
            database = STATE / "gateway/data/stargate.sqlite"
            if recovering and not active(gateway_unit()):
                database = None
            engines = [read_json(ETC / f"engine-{person['id']}.json") for person in cfg["members"]
                       if not recovering or active(officer_unit(cfg, person))]
            return fleet_checkout.local_work_idle(database, engines, active_irc)
        except (OSError, sqlite3.Error, HTTPException, ValueError, KeyError, TypeError):
            return False

    def idle():
        try:
            overview, details = observe()
            return fleet_checkout.idle(overview, details.__getitem__, ships, auxiliary) and services_idle()
        except (OSError, HTTPException, ValueError, KeyError, TypeError):
            return False

    restart_attempted = False

    class CheckoutBusy(Invalid):
        pass

    def activate(rows, restart=True, recovering=False):
        nonlocal restart_attempted
        candidate = validate(config, secrets_snapshot, check_files=False, checkout_rows=rows)
        # The checkout receipt tracks these writes and allows checkout recovery to retry them.
        tracking = TRACK_INSTALL_CHANGES.set(False)
        try:
            render(candidate, read_protected_cache(ETC / "extra-secrets.json", missing_ok=False), source, install=False,
                   bundles=effective_irc_bundles(candidate, {}, generate_missing=True))
        finally:
            TRACK_INSTALL_CHANGES.reset(tracking)
        run(APP / "lib/runtime.py", "check")
        if not restart:
            return
        units = [officer_unit(candidate, person) for person in candidate["members"]]
        if has_repository_refresh(candidate, rear):
            units.append(f"{PREFIX}repo-refresh.socket")
        run("systemctl", "daemon-reload")
        if not services_idle(recovering=recovering):
            raise CheckoutBusy("Fleet checkout waits for running work to finish.")
        restart_attempted = True
        run("systemctl", "restart", *units, gateway_unit())

        def healthy():
            try:
                overview, details = observe()
                expected = {None, *list(candidate["repositories"])[1:]}
                return (fleet_checkout.map_current(overview, details, ships, auxiliary)
                        and all(not (details[person["id"]].get("crew") or {}).get("partial")
                                and {member["id"] for member in details[person["id"]]["crewMembers"]}
                                == {worker["id"] for worker in person["crew"]}
                                and all({item["project"] for item in member["contexts"]} == expected
                                        for member in details[person["id"]]["crewMembers"])
                                for person in captains))
            except (OSError, HTTPException, ValueError, KeyError, TypeError):
                return False

        require(fleet_checkout.wait_for(healthy, 90), "The fleet did not report the expected crew checkouts.")

    users = [GATEWAY, *(f"ss-{person['id']}" for person in cfg["members"])]
    if recovering:
        with fleet_checkout.hold_admission(str(source.bun), drain, users):
            require(fleet_checkout.wait_for(lambda: services_idle(recovering=True), 90),
                    "Fleet checkout recovery is waiting for running work to finish.")
            activate(previous, recovering=True)
            write(registry, json_text(previous), pending=False, durable=True)
            write(rejected, json_text(progress["signature"]), pending=False, durable=True)
            receipt.unlink()
        return

    wanted = desired()
    planned = validate(config, secrets_snapshot, check_files=False, checkout_rows=saved)
    plan = list(fleet_checkout.additions(planned["repositories"], wanted, reservations))
    signature = {"repositories": sorted(set(wanted)), "stargateRef": cfg["stargate"]["ref"]}
    previous_names = {github_repository_key(row["url"]) for row in previous}
    local_names = {github_repository_key(row["url"]) for row in config.get("repositories", [])}
    for repo_id, repository in cfg.get("repositories", {}).items():
        name = github_repository_key(repository["url"])
        if name not in wanted or name not in (previous_names | local_names):
            continue
        reference = STATE / "references" / rear["id"] / repo_id / ".git"
        checkouts = [homes[person["id"]] / "workspace" / repo_id / ".git" for person in captains]
        if reference.exists() and all(path.exists() for path in checkouts):
            report("ready", "The fleet has the repository in its active checkouts.", name)
        else:
            report("failed", "An active checkout is missing on disk. Check the fleet journal and installer configuration.", name)
    if not receipt.exists() and rejected.exists() and read_json(rejected, private=True) == signature:
        print("Fleet checkout waits for the repository list or Stargate revision to change after rollback.")
        for name in sorted(set(wanted) - previous_names - local_names):
            report("waiting", "Checkout activation rolled back. It will retry after the repository list or Stargate revision changes.", name)
        return
    for repo_id, remote in plan:
        name = github_repository_key(remote)
        try:
            if name not in desired():
                continue
            visibility = reservations[repo_id]["private"] if repo_id in reservations else private(remote)
            next_rows = [*saved, {"id": repo_id, "url": remote, "private": visibility}]
            candidate = validate(config, secrets_snapshot, check_files=False, checkout_rows=next_rows)
            reconcile_workspaces({**candidate, "repositories": {repo_id: candidate["repositories"][repo_id]}},
                                 homes, pending=False)
            if name not in desired():
                continue
        except (OSError, Invalid, ValueError, KeyError, subprocess.SubprocessError) as error:
            print(f"Fleet checkout {repo_id} could not be provisioned: {error}", file=sys.stderr)
            report("failed", "The repository could not be prepared. Check the fleet journal and GitHub App access.", name)
            continue
        saved = next_rows
        progress["staged"] = saved
        write(receipt, json_text(progress), pending=False, durable=True)
    if not receipt.exists():
        return
    if not idle():
        for row in saved:
            if row not in previous and (name := github_repository_key(row["url"])) in wanted:
                report("waiting", "The repository is staged. Activation is waiting for the fleet to be idle.", name)
        return

    try:
        with fleet_checkout.hold_admission(str(source.bun), drain, users):
            require(fleet_checkout.wait_for(idle, 90), "Fleet checkout waits for idle officers and crew.")
            authorized = set(desired(defer_failure=True))
            ready = [row for row in saved if row in previous or github_repository_key(row["url"]) in authorized]
            if ready == previous:
                receipt.unlink()
                return
            signature["repositories"] = sorted(authorized)
            write(receipt, json_text({**progress, "staged": ready, "phase": "activating", "signature": signature,
                                      "ircKeys": sorted(active_irc) if active_irc is not None else None}),
                  pending=False, durable=True)
            try:
                activate(ready)
            except CheckoutBusy as error:
                activate(previous, restart=False)
                run("systemctl", "daemon-reload")
                write(receipt, json_text(progress), pending=False, durable=True)
                print(error)
                for row in ready:
                    if row not in previous:
                        events.append(("waiting", "Running fleet work delayed checkout activation.", github_repository_key(row["url"])))
                return
            except (OSError, Invalid, ValueError, subprocess.SubprocessError):
                for row in ready:
                    if row not in previous:
                        events.append(("failed", "Checkout activation failed. See the fleet journal for the recovery result.", github_repository_key(row["url"])))
                activate(previous, restart=restart_attempted, recovering=True)
                write(rejected, json_text(signature), pending=False, durable=True)
                receipt.unlink()
                raise
            write(registry, json_text(ready), pending=False, durable=True)
            rejected.unlink(missing_ok=True)
            receipt.unlink()
            for row in ready:
                if row not in previous:
                    events.append(("ready", "The fleet activated and verified the repository's crew checkouts.", github_repository_key(row["url"])))
    finally:
        for outcome, summary, name in events:
            report(outcome, summary, name)


@contextlib.contextmanager
def install_lock():
    """Hold the fleet installer's lock for the block: a protected regular file of root's. Yields
    the open lock, whose descriptor an apply child inherits."""
    require(engineer_model.protected_parents(INSTALL_LOCK, (0, INSTALL_LOCK_OWNER)),
            f"The fleet installer lock's directory {INSTALL_LOCK.parent} must be protected by root.")
    try:
        lock = os.fdopen(os.open(INSTALL_LOCK, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600), "r+")
    except OSError as error:
        raise Invalid(f"Cannot open the fleet installer lock {INSTALL_LOCK} ({error.strerror}).") from None
    with lock:
        info = os.fstat(lock.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == INSTALL_LOCK_OWNER and not info.st_mode & 0o022,
                "The fleet installer lock must be a protected regular file owned by root.")
        fcntl.flock(lock, fcntl.LOCK_EX)
        named = os.stat(INSTALL_LOCK, follow_symlinks=False)  # After any wait: still the path's own file.
        require((named.st_dev, named.st_ino) == (info.st_dev, info.st_ino),
                "The fleet installer lock was replaced while it was being taken.")
        yield lock


def maintain(action):
    with install_lock():
        config = read_json(ETC / "fleet.json", private=True)
        secret_config = read_json(ETC / "secrets.json", private=True)
        cfg = validate(config, secret_config, check_files=False)
        homes = {person["id"]: STATE / "agents" / person["id"] for person in cfg["members"]}
        settings = cfg["maintenance"]
        if action == "mirrors":
            reconcile_workspaces(cfg, homes, refresh_only=True)
        elif action == "tools":
            install_toolchains(cfg, homes, update=True)
        elif action == "cache" and "mbxMinFreeGiB" in settings:
            require(not build_health(cfg, "cache"), "Build cache maintenance failed.")
        elif action == "prune":
            run("journalctl", "--namespace=subspace-fleet", "--rotate", f"--vacuum-time={settings['logDays']}d")
            prune_worktrees(cfg["repositories"], cfg["members"], homes, settings["worktreeDays"])
        elif action == "checkouts":
            provision_fleet_checkouts(config, secret_config, cfg, homes)
        else:
            raise Invalid("Unknown maintenance task.")


def record_provisioned_accounts(extra, names):
    """Add names to the protected cache's provisionedLocalAccounts, durably, before local IRC seeds them: a later
    Engineer cannot claim one for the first time (engineer_credentials.resolve). Ergo itself is never read."""
    provisioned = provisioned_local_accounts(extra)
    if {name.lower() for name in names} <= provisioned:
        return
    extra["provisionedLocalAccounts"] = sorted(provisioned | {name.lower() for name in names})
    write(ETC / "extra-secrets.json", json_text(extra), 0o600, pending=False, durable=True)


def irc_build_verified(checkout, ref):
    """Whether the IRC source at checkout builds its irc service (a build: key in that service of
    subspace-irc/compose.yaml) from a work tree clean at ref, so a revision label states its build input."""
    try:
        lines = (checkout / "subspace-irc/compose.yaml").read_text().splitlines()
    except OSError:
        return False
    # Only attest the bundled Compose layout. Other build contexts and additional build inputs are unknown.
    try:
        index = lines.index("services:")
    except ValueError:
        return False
    if lines[index + 1:index + 4] != ["  irc:", "    build:", "      context: ."]:
        return False
    if any(line.startswith("      ") for line in lines[index + 4:index + 5]):
        return False
    git = ["git", "-C", str(checkout)]
    head = subprocess.run([*git, "rev-parse", "--verify", "HEAD^{commit}"], capture_output=True, text=True)
    status = subprocess.run([*git, "status", "--porcelain", "--untracked-files=normal", "--ignored"],
                            capture_output=True, text=True)
    return head.returncode == status.returncode == 0 and head.stdout.strip() == ref and not status.stdout


def render_irc(cfg, service_passwords, extra):
    local = cfg["irc"]["compose"]
    config_dir = ETC / "irc"
    directory(config_dir, 0o700)
    account_path = config_dir / "accounts.json"
    operator_path = config_dir / "operator-password"
    channel_path = config_dir / "channels.json"
    passwords = {**cfg["passwords"], **service_passwords}
    channels = set(local["channels"]) | set(cfg["irc"]["channels"])
    channels.update(cfg[role]["channel"] for role in ("medical", "engineer") if cfg[role])
    entries = [{"name": name, "password": password} for name, password in sorted(passwords.items())]
    if cfg["irc"]["auth"] == "certificate":
        for person in cfg["members"]:
            path = irc_client_pem(person["id"])
            entries.append({"name": person["account"], "fingerprint": irc_fingerprint(path.read_text(), str(path))})
    # The operator too: Ergo seeds its account from IRC_OPER_NAME (below), so no later Engineer may first claim it.
    record_provisioned_accounts(extra, [*(entry["name"] for entry in entries), local["operator"]])
    write(account_path, json_text(entries), 0o440, ERGO_GID)
    write(operator_path, cfg["operatorPassword"] + "\n", 0o440, ERGO_GID)
    audit = cfg["irc"]["auditChannel"]
    channel_seeds = [{"name": name} for name in sorted(channels - {audit})]
    if audit:
        officers = {person["account"] for person in cfg["members"]}
        readers = set(cfg["irc"]["allowedAccounts"]) & passwords.keys()
        channel_seeds.append({"name": audit, "topic": "Fleet Audit · Agent activity",
                              "privateAccounts": sorted(officers | readers)})
    write(channel_path, json_text(channel_seeds), 0o440, ERGO_GID)
    environment = {
        "IRC_PLAIN_BIND": LOOPBACK, "IRC_PLAIN_PORT": 6667 if cfg["irc"]["tls"] else cfg["irc"]["port"],
        "IRC_TLS_BIND": f"[{local['tlsBind']}]" if ":" in local["tlsBind"] else local["tlsBind"],
        "IRC_TLS_PORT": local["tlsPort"],
        "IRC_WS_BIND": LOOPBACK, "IRC_WS_PORT": 8097,
        "IRC_SERVER_NAME": local["serverName"],
    }
    write(config_dir / "compose.env", "".join(f"{key}={value}\n" for key, value in environment.items()))
    volumes = [
        f"{account_path}:/run/subspace/accounts.json:ro",
        f"{operator_path}:/run/subspace/operator-password:ro",
        f"{channel_path}:/run/subspace/channels.json:ro",
    ]
    service_env = {
        "IRC_ACCOUNTS_FILE": "/run/subspace/accounts.json",
        "IRC_CHANNELS_FILE": "/run/subspace/channels.json",
        "IRC_OPER_NAME": local["operator"],
        "IRC_OPER_PASSWORD_FILE": "/run/subspace/operator-password",
    }
    for setting, var, filename in (("tlsCert", "IRC_TLS_CERT", "fullchain.pem"), ("tlsKey", "IRC_TLS_KEY", "privkey.pem")):
        if setting in local:
            location = config_dir / filename
            write(location, Path(local[setting]).read_text(), 0o440, ERGO_GID)
            volumes.append(f"{location}:/run/subspace/{filename}:ro")
            service_env[var] = f"/run/subspace/{filename}"
    history = local["history"]
    service = {"environment": service_env, "volumes": volumes}
    if cfg["engineer"]:
        # The Engineer's survey observes the container by this name, and its image's revision only when it is verified
        # build input: a build the source defines, from a checkout clean at the pin. Else the revision stays unknown.
        service["container_name"] = engineer_model.IRC_CONTAINER
        if irc_build_verified(source_checkout(APP, "irc", local["ref"]), local["ref"]):
            service["build"] = {"labels": {"org.opencontainers.image.revision": local["ref"]}}
    override = {"services": {"irc": service}}
    service_env["IRC_HISTORY_DATABASE"] = history["database"]
    history_path = config_dir / "history-password"
    if history["database"] == "postgresql":
        write(history_path, cfg["historyPassword"], 0o440, ERGO_GID)
        volumes.append(f"{history_path}:/run/subspace/history-password:ro")
        service_env.update({
            "IRC_POSTGRES_HOST": history["host"], "IRC_POSTGRES_PORT": history["port"],
            "IRC_POSTGRES_USER": history["user"], "IRC_POSTGRES_DATABASE": history["name"],
            "IRC_POSTGRES_SSL_MODE": history["sslMode"], "IRC_POSTGRES_PASSWORD_FILE": "/run/subspace/history-password",
        })
        if "network" in history:
            service["networks"] = ["default", history["network"]]
            override["networks"] = {history["network"]: {"external": True}}
    else:
        history_path.unlink(missing_ok=True)
    hook_path = config_dir / "api-hook-token"
    if "localApiIrcHook" in local:
        token = local_irc_hook_token(local["localApiIrcHook"])
        write(hook_path, token + "\n", 0o440, ERGO_GID)
        volumes.append(f"{hook_path}:/run/subspace/api-hook-token:ro")
        service_env.update(IRC_AUTH_API_URL="http://api:3000",
                           IRC_AUTH_API_TOKEN_FILE="/run/subspace/api-hook-token", IRC_AUTH_API_ALLOW_HTTP="true")
        api_network = "subspace-api_default"
        if api_network not in service.setdefault("networks", ["default"]):
            service["networks"].append(api_network)
        override.setdefault("networks", {})[api_network] = {"external": True}
    else:
        hook_path.unlink(missing_ok=True)
    write(config_dir / "override.json", json_text(override))
    write(config_dir / "source", str(source_checkout(APP, "irc", local["ref"]) / "subspace-irc") + "\n")
    unit = f"{PREFIX}irc.service"
    write(SYSTEMD / unit, f"""[Unit]
Description=Subspace Ergo IRC
Requires=docker.service
After=docker.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart={APP}/lib/runtime.py irc up
ExecStop={APP}/lib/runtime.py irc stop
TimeoutStartSec=600
[Install]
WantedBy=multi-user.target
""", 0o644)
    return unit


def service_irc(cfg, account_name, room, password):
    """A fleet service's own IRC sign-in: the fleet's server, through its CA when it has one."""
    irc = {key: cfg["irc"][key] for key in ("host", "port", "tls")}
    if "caFile" in cfg["irc"]:
        irc["caFile"] = str(ETC / "irc-ca.pem")
    return {**irc, "account": account_name, "channel": room, "password": password}


def engineer_units(cfg, service_passwords, others, checkout=None, *, status_group=None):
    """The Chief Engineer's settings and units, or nothing while it is off; its account and state stay. Turned off,
    its settings stay until install.sh's start_engineer has retired the units that read them."""
    path = ETC / "engineer.json"
    if not (engineer := cfg["engineer"]):
        return []
    user, home = engineer_account()
    account_name = engineer["account"]
    irc = service_irc(cfg, account_name, engineer["channel"], service_passwords[account_name])
    choice = engineer["model"]
    profile = opencode_models(cfg, choice, {choice["family"]: [choice["model"]]})
    # Every install rewrites the proxy key here, so a rotated key reaches the Engineer.
    settings = engineer_install.settings(
        cfg, home=home, irc=irc, units=[*others, *engineer_install.UNITS], etc=ETC, app=APP,
        stargate_checkout=checkout or source_checkout(APP, "stargate", cfg["stargate"]["ref"]),
        session_model=session_model(choice), bootstrap=installer_io.BOOTSTRAP_CHECKOUT)
    # The profile first, so engineer.json never names a profile that is not there yet.
    gid = engineer_install.check_account(STATE)
    require(gid is not None, "The Chief Engineer's account is missing; its settings were not written.")
    uid = pwd.getpwnam(user).pw_uid
    if status_group is not None:
        settings["statusGroup"] = status_group
    check_gid = engineer_install.provision_check_group() if engineer_install.UPDATE_ENABLED else None
    files = engineer_install.unit_files(home, ETC, APP, owner=(uid, gid), memory_mib=memory.total_memory(),
                                        kernel=os.uname().release, update=engineer.get("update"), check_gid=check_gid)
    write(ETC / "engineer-opencode.json", json_text(engineer_install.model_profile(profile, APP)), 0o640, gid, no_acl=True)
    write(path, json_text(settings), 0o640, gid, no_acl=True)  # Its group alone reads it: no ACL may add a reader.
    for name, text in files.items():
        write(SYSTEMD / name, text, 0o644)
    return list(files)


def medical_units(cfg, extra, service_passwords, after, *, provision):
    path = ETC / "medical.json"
    medical = cfg["medical"]
    if medical is None:
        path.unlink(missing_ok=True)
        return []
    credentials = extra["medical"]
    account_name = medical["account"]
    irc = service_irc(cfg, account_name, medical["channel"], service_passwords[account_name])
    settings = {key: medical[key] for key in ("baseUrl", "permalinkHost", "organisation", "projects", "environment", "http5xxTag")}
    settings.update(irc=irc, token=credentials[SENTRY_TOKEN[-1]],
                    target=medical["target"]["account"] if medical["target"] else None)
    write(path, json_text(settings))
    home = STATE / "medical"
    provision(MEDICAL, home)
    service = serve_unit(
        "medical", "Poll Sentry for fleet errors",
        f"{APP}/lib/medical.py %d/{path.name} {home}/receipts.sqlite3",
        MEDICAL, after, user_paths=[home], oneshot=True, toolchain=False, credential=path,
        service_options=["TimeoutStartSec=5min", "SystemCallFilter=@system-service",
                         "SystemCallArchitectures=native", "RestrictNamespaces=yes",
                         "MemoryDenyWriteExecute=yes", "PrivateIPC=yes"],
    )
    timer = f"{PREFIX}medical.timer"
    write(SYSTEMD / timer, "\n".join([
        "[Unit]", "Description=Poll Sentry for the Subspace medical ship", "",
        "[Timer]", "OnBootSec=1min", f"OnUnitInactiveSec={medical['intervalSeconds']}s",
        "AccuracySec=1s", "", "[Install]", "WantedBy=timers.target", "",
    ]), 0o644)
    return [service, timer]


def slack_participant_ports(agents):
    return {number for person in agents if "participants" in person.get("slack", {})
            if (number := slack_loopback_port(person["slack"]["participants"]["backend"]["url"])) is not None}


def allocate_ports(cfg):
    """Keep saved reservations and return the ports of the engines this run will start."""
    path = STATE / ENGINE_PORTS
    ports = read_json(path) if path.exists() else {}
    participant_ports = slack_participant_ports(cfg["members"])
    require(not participant_ports & set(cfg["listeners"]), "A listener conflicts with a Slack participant engine port.")
    unavailable = set(ports.values()) | set(cfg["listeners"]) | participant_ports
    active = {}
    for person in cfg["members"]:
        if person["harness"]["type"] != "opencode":
            continue
        if person["id"] not in ports:
            number = next((candidate for candidate in range(4096, 65536) if candidate not in unavailable), None)
            require(number is not None, "No port remains for an OpenCode engine.")
            ports[person["id"]] = number
            unavailable.add(number)
        number = ports[person["id"]]
        require(number not in cfg["listeners"], f"Fleet listener {number} is {engine_owner(person['id'])} port.")
        require(number not in participant_ports,
                f"Slack participant engine port {number} is {engine_owner(person['id'])} port.")
        active[person["id"]] = number
    require(len(set(active.values())) == len(active), "OpenCode engines need distinct ports.")
    write(path, json_text(ports))
    return active


def stakeholder_settings(cfg, tokens, backend, user, data, environment, *, quota_watch=True):
    integrations = cfg["integrations"]
    settings, writable = {}, []
    if slack := integrations["slack"]:
        environment.update(SLACK_APP_TOKEN=tokens["slack-app-token"], SLACK_BOT_TOKEN=tokens["slack-bot-token"])
        settings["bots"] = [{
            "id": "fleet-stakeholder-slack", "backend": backend,
            "slack": {"appId": slack["appId"], "appTokenEnv": "SLACK_APP_TOKEN", "botTokenEnv": "SLACK_BOT_TOKEN"},
            "access": {"users": slack["users"], "channels": slack["channels"], "mentionOnly": True},
        }]
    if teams := integrations["teams"]:
        socket_dir = STATE / "teams"
        directory(socket_dir, 0o2750, user, teams.get("socketGroup", user))
        writable.append(socket_dir)
        access = {"users": teams.get("users", []), "channels": teams.get("channels", [])}
        project_chat = teams.get("projectChatAccess")
        if project_chat:
            access.update(projectOnly=True, replyToDeniedRequests=True)
            environment["FLEET_TEAMS_PROJECT_CHAT_AGENT"] = fleet_records.agent_name(cfg, cfg["members"][0])
        settings["teams"] = [{
            "id": "fleet-stakeholder-teams", "backend": backend,
            "tenantId": teams["tenantId"], "botClientId": teams["botClientId"], "socketPath": str(socket_dir / "bot.sock"),
            "access": access,
            **({"projectChatAccess": project_chat} if project_chat else {}),
        }]
        if hosts := teams.get("attachmentFileHosts"):
            settings["teams"][0]["attachmentFileHosts"] = hosts
    usage = integrations["usage"]
    if quota_watch and "reportChannel" in usage:
        settings["quotaWatch"] = {
            "proxy": quota_proxy(cfg, data.parent),
            "stateFile": str(data / "quota.json"), "providers": usage["providers"],
            # The rear admiral posts as its stakeholder bot, or as its own Slack bot when it has that instead.
            "report": {"bot": "fleet-stakeholder-slack" if slack else slack_bot_id(cfg["members"][0]["id"]),
                       "channel": usage["reportChannel"]},
        }
    return settings, writable


def agent_dispatch_settings(cfg, source):
    """Stargate's agentDispatch block for the rear admiral's gateway, and the environment it reads.

    The block names only the token's variable; the token goes in the gateway's private runtime settings.
    """
    dispatch = cfg["agentDispatch"]
    if not dispatch:
        return None, {}
    rear, captains = cfg["members"][0], cfg["members"][1:]
    # The dispatcher finds captains in the API's fleet roster by agent name; an unlisted name is its own IRC
    # account. Register each captain under its member ID or its name, and both map to its account here.
    accounts = {}
    for person in captains:
        for name in (person["id"], person["name"]):
            if re.fullmatch(r"[A-Za-z0-9-]{1,64}", name) and name != person["account"]:
                accounts[name] = person["account"]
    supports_assignment_requests = source.has("assignment_requests")
    signed = dispatch["token"] is None
    api = {"socketPath": str(agent_socket(rear["id"]))} if signed else {
        "baseUrl": cfg["api"]["url"], "tokenEnv": DISPATCH_TOKEN_ENV,
    }
    block = {
        "enabled": dispatch["enabled"], "fleet": registered_fleet(cfg),
        "api": api,
        "messaging": {"type": "irc", "registration": rear["id"], "channel": cfg["irc"]["commandChannel"]},
        "captainAccounts": accounts,
        **({"decisionOutcomeDms": True} if dispatch["decisionOutcomeDms"] else {}),
        **{key: dispatch[key] for key in DISPATCH_DEFAULTS},
    }
    if "morningSummary" in dispatch:
        summary = dispatch["morningSummary"]
        block["morningSummary"] = summary
        if summary and not signed:
            block["morningSummary"] = {**summary, "socketPath": str(agent_socket(rear["id"]))}
    elif source.has("morning_summary"):
        block["morningSummary"] = False
    reserved = [person["account"] for person in captains if person["crew"]
                and all(worker.get("scheduling") == "human" for worker in person["crew"])]
    if reserved and dispatch["enabled"]:
        block["humanDirectedCaptains"] = reserved
    if supports_assignment_requests and dispatch["enabled"]:
        block["readyOffers"] = dispatch["readyOffers"]
        if parent := dispatch.get("readyOfferParentId"):
            block["readyOfferParentId"] = parent
        block["assignmentRequests"] = {
            "reminderSeconds": dispatch["assignmentReminderSeconds"],
            # Replies need a ship route even without crew. Assignment requests still require a capacity reply.
            "shipChannels": {person["account"]: person["channel"] for person in captains
                             if person["crew"] or dispatch["commentReplyWake"]},
            **({"commentReplyWake": True} if dispatch["commentReplyWake"] else {}),
        } if dispatch["assignmentRequests"] else None
    return block, {} if signed else {DISPATCH_TOKEN_ENV: dispatch["token"]}


def has_repository_refresh(cfg, person):
    return person["role"] == "rear_admiral" and bool(cfg.get("repositories"))


def repository_refresh_command(source):
    return [*source.tool("repo-refresh.ts"), "mcp", "--socket", "/run/subspace-fleet-repo-refresh.sock"]


def repository_refresh_policy(tool, repository, peer):
    from workspaces import private_credentials
    policy = read_json(ETC / "repo-refresh.json")
    require(tool in {"refresh_origin", "read_origin_file"} and repository in policy["repositories"],
            "Unknown configured repository operation.")
    repo = policy["repositories"][repository]
    rear = policy["rearAdmiral"]
    reader = f"ss-{rear}"
    owner = "ss-fleet-repos"
    caller_uid = pwd.getpwnam(reader).pw_uid
    require(str(peer) == str(caller_uid), "Repository refresh socket caller differs from the authorised officer.")
    checkout = STATE / "references" / rear / repository
    origin = repo["url"]
    mirror = STATE / "repositories" / f"{repository}.git"
    credentials = (private_credentials(APP / "lib/github_app.py", origin, reader, timeout=18)
                   if repo["private"] and tool == "refresh_origin" else
                   {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "credential.helper", "GIT_CONFIG_VALUE_0": ""})
    return {
        "checkout": str(checkout), "checkoutUid": pwd.getpwnam(owner).pw_uid,
        "callerUid": caller_uid, "origin": origin,
        "expectedOrigin": origin if repo["private"] else str(mirror),
        "gitRunner": ["/usr/sbin/runuser", "-u", owner, "--"],
        "gitOptions": ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
                       "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "protocol.http.allow=always"],
        "gitEnvironment": {"PATH": "/usr/bin:/bin", "GIT_TERMINAL_PROMPT": "0", "GIT_CONFIG_NOSYSTEM": "1",
                           "GIT_CONFIG_GLOBAL": "/dev/null", **credentials},
    }


def repository_refresh_units(cfg, source):
    rear = cfg["members"][0]
    if not has_repository_refresh(cfg, rear):
        (ETC / "repo-refresh.json").unlink(missing_ok=True)
        return []
    write(ETC / "repo-refresh.json",
          json_text({"rearAdmiral": rear["id"], "repositories": cfg["repositories"]}))
    user = f"ss-{rear['id']}"
    socket_unit = f"{PREFIX}repo-refresh.socket"
    service_unit = f"{PREFIX}repo-refresh@.service"
    git_directories = " ".join(f"-{STATE}/references/{rear['id']}/{repo}/.git"
                               for repo in cfg["repositories"])
    write(SYSTEMD / socket_unit, f"""[Unit]
Description=Rear admiral repository refresh socket
[Socket]
ListenStream=/run/subspace-fleet-repo-refresh.sock
SocketUser={user}
SocketGroup={user}
SocketMode=0600
Accept=yes
MaxConnections=32
RemoveOnStop=yes
[Install]
WantedBy=sockets.target
""", 0o644)
    broker = " ".join([*source.tool("repo-refresh.ts"), "serve", "--", "/usr/bin/python3",
                       str(APP / "lib/runtime.py"), "repo-refresh-policy"])
    write(SYSTEMD / service_unit, f"""[Unit]
Description=Fetch rear admiral repository origin refs
[Service]
ExecStart={broker}
StandardInput=socket
StandardOutput=null
RuntimeMaxSec=100
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths={git_directories}
PrivateTmp=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
""", 0o644)
    return [service_unit, socket_unit]


# The fleet's job ledger (lib/fleet_job.py): one directory per officer that only it writes and every officer reads
# through fleet_job.GROUP, which each engine joins (render_engine). The group has no static members.
FLEET_JOB_STATUS = ("fleet-job status", "fleet-job status *")
# Each officer's unit joins the ledger's group: an OpenCode engine, or a Claude Agent SDK officer's own gateway.
JOB_LEDGER_READER = f"SupplementaryGroups={fleet_job.GROUP}"


def jobs_directory():
    return STATE / "jobs"


def job_ledger_group():
    try:
        return grp.getgrnam(fleet_job.GROUP).gr_gid
    except KeyError:
        run("groupadd", "--system", "--", fleet_job.GROUP)
        return grp.getgrnam(fleet_job.GROUP).gr_gid


def fleet_job_script(cfg):
    """The fleet-job command: the installed policy decides whether a busy lock waits; the test overrides never reach it."""
    policy = cfg.get("sharedBuildCapacity", "coordinated")
    return ("#!/bin/sh\nexec /usr/bin/env -u FLEET_JOB_STATE -u FLEET_JOB_OFFICER -u FLEET_JOB_FLEET_LOCK "
            f'FLEET_JOB_POLICY={policy} /usr/bin/python3 {APP}/lib/fleet_job.py "$@"\n')


def job_ledger(cfg, owners):
    """The ledger's directories, owned by each officer in the shared group (directories 0750, setgid so new files
    keep the group), and the fleet-job command."""
    group, jobs = job_ledger_group(), jobs_directory()
    directory(jobs, 0o750, "root", group)
    for person in cfg["members"]:
        directory(jobs / person["id"], 0o2750, owners.officer(person["id"]), group)
    write(APP / "bin" / fleet_job.COMMAND, fleet_job_script(cfg), 0o755)


def crew_mapping_units(cfg):
    rear = cfg["members"][0]
    command = APP / "bin" / crew_mapping.COMMAND
    if not crew_mapping.enabled(cfg, rear):
        command.unlink(missing_ok=True)
        return []
    user = f"ss-{rear['id']}"
    script = APP / "lib/crew_mapping.py"
    token_file = STATE / "gateway/data/api-token"
    port = cfg["stargate"]["api"]["port"]
    ships = "".join(f" {person['id']}" for person in cfg["members"][1:] if person["harness"]["type"] == "opencode")
    path = crew_mapping.SOCKET_PATH
    write(command, f'#!/bin/sh\nexec /usr/bin/python3 {script} query {path} "$@"\n', 0o750, user)
    socket_unit = f"{PREFIX}crew-mapping.socket"
    service_unit = f"{PREFIX}crew-mapping@.service"
    write(SYSTEMD / socket_unit, f"""[Unit]
Description=Rear admiral crew mapping socket
[Socket]
ListenStream={path}
SocketUser={user}
SocketMode=0600
Accept=yes
MaxConnections=4
RemoveOnStop=yes
[Install]
WantedBy=sockets.target
""", 0o644)
    write(SYSTEMD / service_unit, f"""[Unit]
Description=Read fleet crew project mappings
[Service]
ExecStart=/usr/bin/python3 {script} serve {port} {token_file}{ships}
StandardInput=socket
StandardOutput=socket
StandardError=journal
RuntimeMaxSec=50
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
RestrictAddressFamilies=AF_UNIX AF_INET
IPAddressDeny=any
IPAddressAllow=localhost
""", 0o644)
    return [service_unit, socket_unit]


def bootstrap_readable(bootstrap):
    """An unprivileged plan leaves an unreadable bootstrap to the real run."""
    if os.geteuid():
        unreadable_directory = unreadable_file = False

        def walk_error(error):
            nonlocal unreadable_directory
            unreadable_directory |= not isinstance(error, FileNotFoundError)

        for top, _, files in os.walk(bootstrap, onerror=walk_error):
            unreadable_file |= any(not os.access(Path(top, name), os.R_OK) for name in files)
        if unreadable_directory or unreadable_file:
            raise installer_io.unreadable(f"Cannot read {bootstrap} to check it.")


def require_bootstrap(bootstrap, manifest, *, installed=False):
    require(manifest is not None, "Run install.sh to check the candidate installer payload.")
    label = engineer_source.INSTALLED_PAYLOAD if installed else "incoming installer payload"
    problem = engineer_source.repair_source_problem(bootstrap, manifest, installer_io.run, detail=True, label=label)
    if problem:
        hint = " Dispatch omits the optional agent skill." if problem.source == roles.API_SKILL_SOURCE else ""
        raise Invalid(f"Chief Engineer cannot reapply: {problem}. Run guided setup or provide a matching root-owned "
                      f"bootstrap copy at {bootstrap}, including the same optional files as the installer payload.{hint}")


def before_engineer_render(cfg, install):
    if not cfg["engineer"]:
        engineer_install.revoke_sudo()
    else:
        try:
            engineer_install.verified_identity_or_revoke(STATE)
        except Invalid as error:
            raise people.IdentityError(str(error)) from error
        if install:
            engineer_install.check_sudo()


def after_engineer_render(cfg, install):
    if not (cfg["engineer"] and install):
        return
    require(engineer_install.verified_identity_or_revoke(STATE),
            "The Chief Engineer's account is missing; sudo was not granted.")
    require_bootstrap(installer_io.BOOTSTRAP_CHECKOUT, APP / "lib/installer-payload.sha256", installed=True)
    # Keep a published grant even if a later step fails, so the Engineer can repair that install.
    engineer_install.grant_sudo()
    engineer_install.verify_sudo()


def resolve_hosts(cfg, *, accounts, strict=True, services=None, admit=None):
    """Resolve service and operator identities independently and check only their network role separation. admit
    checks the retained Engineer grant against the service identities first, so no dashboard error can skip it."""
    hosts = people.resolve(people.inputs(cfg, services), state=STATE, strict=strict, accounts=accounts)
    if admit is not None:
        admit(hosts)
    operators = people.operator_uids(cfg["operators"], accounts)
    people.check_separation(hosts, operators)
    if gateway := cfg["loopbackGateway"]:
        web.check_gateway_host(gateway, hosts.gateway_passwd)
    return hosts, operators


def render(cfg, extra, source=None, prune=False, *, install=True, stage=None, bundles=None, sites=None,
           restore=False, restore_report=True):
    before_engineer_render(cfg, install)
    if source is None:
        source = stargate_features(source_checkout(APP, "stargate", cfg["stargate"]["ref"]))
    require_stargate_capabilities(cfg, source)
    if install:
        # Refuse operator overlap and unsafe gateway ownership before creating accounts or writing firewall rules.
        accounts = people.Accounts()
        admit = None if stage is None else (
            lambda hosts: engineer_admission.check_retained(engineer_grant.PATH, hosts, accounts=accounts))
        resolve_hosts(cfg, accounts=accounts, admit=admit)
    render_fleet(cfg, extra, source, prune, install=install, request_stage=stage, bundles=bundles, sites=sites,
                 restore=restore, restore_report=restore_report)
    after_engineer_render(cfg, install)


def service_irc_passwords(cfg, extra):
    """{account: password} of the service accounts the fleet signs in to IRC: the Engineer's and the medical ship's."""
    engineer = engineer_credentials.EngineerCredentials.load(extra.get("engineer", {}))
    engineer.check_reservations(claimed_irc_accounts(cfg["irc"], cfg["members"], cfg["medical"]), cfg)
    passwords = {}
    if cfg["engineer"]:
        passwords[cfg["engineer"]["account"]] = engineer.password(cfg)
    if cfg["medical"]:
        passwords[cfg["medical"]["account"]] = extra["medical"][MEDICAL_IRC_PASSWORD[-1]]
    return passwords


def render_fleet(cfg, extra, source, prune, *, install: bool, request_stage=None, bundles=None, sites=None,
                 restore=False, restore_report=True):
    """Install the firewall with resolved people, or render for maintenance without resolving them. A restore
    reads no repository's URL (reconcile_workspaces offline) and, unless restore_report is False, as for
    commission's render after the install's own, names each officer that cannot start for it."""
    if cfg.get("sucoReads"):
        suco.verify(suco.catalogue(cfg["sucoReads"]))
    slug_path = STATE / "slug"
    if slug_path.exists():
        require(slug_path.read_text().strip() == cfg["slug"], "Fleet slug is immutable on this VM.")
    accounts, active = people.Accounts(), {}

    def provision(user, home, *args):
        entry = active[user] = account(user, home, *args, accounts=accounts)
        return entry

    roles = provision_accounts(cfg, provision=provision)
    service_passwords = service_irc_passwords(cfg, extra)
    owners = people.Owners(active, roles)
    write(slug_path, cfg["slug"] + "\n")
    roots = captain_roots(cfg)
    pins = captain_pins(cfg, roots)
    rear_session = rear_pin(cfg)
    rear_directory = rear_workspace(cfg)
    withdraw_ready(pins)
    # Record each captain's root before its checkouts are cloned, so a later run keeps it (captain_roots).
    write(ETC / "session-roots.json",
          json_text({**recorded_roots(), **{agent_id: root["mode"] for agent_id, root in roots.items()}}))
    # RUN_ROOT before anything under it (the agents', previews' and gateways' directories), once the roots are
    # checked.
    run_directories()
    tokens = {**extra["tokens"], **extra.get("slack", {}).get(cfg["members"][0]["id"], {})}
    if not management_key_wanted(cfg):
        tokens.pop("proxy-management-key", None)
    proxy_unit = f"{PREFIX}proxy.service"
    web_unit = f"{PREFIX}web.service"
    previous_units = fleet_sections.decode_unit_list(UNITS.read_bytes().decode("utf-8"))[0] if UNITS.exists() else ()
    if install:
        # A dot keeps snapshot keys outside the alphabet accepted for model client keys.
        snapshot_key = f"ss.{secrets.token_hex(32)}" if collects_usage(cfg, source) else None
        stage = ETC / "staged-proxy"
        # Only activation starts a cutover. It may have removed the collector files even if a failed restage
        # removed the old staged proxy.json; neither a restage nor an offline render clears the cutover marker. One
        # main's earlier activation left without a marker is recognised too (legacy_cutover), the cheap checks first.
        for name in ("proxy.json", *USAGE_COLLECTOR_FILES):
            (stage / name).unlink(missing_ok=True)
        staged = (snapshot_key is not None or (stage / PROXY_CUTOVER).exists()
                  or (ETC / USAGE_COLLECTOR_CONFIG).exists() or legacy_cutover())
        if staged:
            directory(stage, 0o700)
        proxy, proxy_uid = render_proxy(cfg, snapshot_key or tokens.get("proxy-management-key"),
                                        stage=stage if staged else None, provision=provision)
        units = [proxy]
        if snapshot_key is not None:
            units.extend(usage_collector_units(cfg, source, snapshot_key, stage, owners[PROXY]))
        collector_uid = proxy_uid if snapshot_key is not None else None
        quota_settings = {}
    else:
        # Checkout changes and commissioning restart the engines and gateway with their installed quota settings.
        installed_gateway = read_json(ETC / "stargate.json")
        quota_settings = {name: installed_gateway[name] for name in ("usageGuard", "quotaWatch")
                          if name in installed_gateway}
        collector_uid = quota_settings.get("usageGuard", {}).get("snapshotOwnerUid")
        units = [unit for unit in previous_units if unit in (proxy_unit, *USAGE_COLLECTOR_UNITS)]
    nett_units = nett_install.render(cfg.get("nettAccess"), cfg["members"], STATE, APP, owners, provision,
                                     directory, write, save_settings, serve_unit)
    units.extend(nett_units)
    units.extend(repository_refresh_units(cfg, source))
    # Every officer's memory and task limits, sized from this VM's memory and the fleet (lib/memory.py).
    limits = memory_plan(cfg)["limits"]
    directory(STATE / "sessions", 0o711)
    seed_path = STATE / "engine.seed"
    if not seed_path.exists():
        write(seed_path, secrets.token_hex(32) + "\n")
    seed = bytes.fromhex(seed_path.read_text().strip())
    ports = allocate_ports(cfg)

    _, gateway_home = gateway_account()
    sockets = []
    if enrolled(cfg):
        # A hosted API: the gateway user keeps the fleet's enrolment token and, through Stargate, each officer's
        # key and signing-proxy socket.
        own_file(gateway_home / ENROLMENT_TOKEN, extra["tokens"][ENROLMENT_TOKEN] + "\n", owners.gateway)
        write(SUBSPACE_REQUEST, subspace_request_script(cfg, source), 0o755)
    elif AGENT_TMPFILES.exists():
        AGENT_TMPFILES.unlink()
    if not enrolled(cfg):
        SUBSPACE_REQUEST.unlink(missing_ok=True)
    if "caFile" in cfg["irc"]:
        write(ETC / "irc-ca.pem", Path(cfg["irc"]["caFile"]).read_text(), 0o644)
    # The root-owned parent makes the wildcard safe for active and retired
    # officer exports. systemd-tmpfiles ages contents without following links.
    write(OFFICER_EXPORT_TMPFILES, f"e {STATE}/file-exports/* - - - 30d -\n", 0o644)
    install_screenshots(cfg)
    flint = cfg["screenshots"] and screenshots.flint_ready(screenshots.pins())
    homes = {}
    documents = {}
    for person in cfg["members"]:
        agent_id = person["id"]
        user, home = officer_account(person)
        homes[agent_id] = home
        run("mkdir", "-p", "--", home / "workspace", user=user)
        configure_git(person, user, home, prune, cfg["protectedBranches"], cfg["workflowRepositories"])
        if subspace_mcp_url(cfg) or enrolled(cfg):
            run("mkdir", "-p", "-m", "700", "--", home / "outbox", user=user)
            directory(STATE / "file-exports", 0o711)
            directory(officer_file_exports(person), 0o2750, owners.officer(agent_id), owners.gateway.gid)
        if mockups.enabled(cfg, person):
            run("mkdir", "-p", "-m", "700", "--", mockups.staging(home), user=user)
        references = STATE / "references" / agent_id if cfg["repositories"] else None
        documents[agent_id] = role_documents(cfg, person, references, home, flint=flint, features=source)
        if enrolled(cfg) and not person.get("humanControlled"):
            add_request_guidance(documents[agent_id], [SUBSPACE_REQUEST.name])
        subprocess.run(
            ["runuser", "-u", user, "--", str(APP / "lib/runtime.py"), "role"],
            input=json_text(documents[agent_id]), text=True, check=True,
        )
        if person["role"] == "captain":
            # The workspace's own AGENTS.md and CLAUDE.md, written as the captain beside its checkouts, never in one.
            subprocess.run(
                ["runuser", "-u", user, "--", str(APP / "lib/runtime.py"), "workspace-instructions"],
                input=json_text(workspace_documents(cfg, person, roots[agent_id]["path"], home)), text=True,
                check=True,
            )
        files = extra["cloud"].get(agent_id, {})
        if files or (home / ".config/subspace/cloud/.installer-files").is_file():
            subprocess.run(
                ["runuser", "-u", user, "--", str(APP / "lib/runtime.py"), "cloud", str(prune).lower()],
                input=json_text(files), text=True, check=True,
            )
    units.extend(crew_mapping_units(cfg))
    job_ledger(cfg, owners)
    if enrolled(cfg):
        # The socket directories are owned by groups created with the officer accounts above.
        sockets = agent_socket_directories(cfg, owners)
    configure_github_officer_tools(cfg, source, homes)
    if restore:
        restore_workspaces(cfg, homes, provision, roots, rear_directory, report=restore_report)
    else:
        reconcile_workspaces(cfg, homes, provision=provision)
    databases, engines = [], []
    registrations, environments = {}, {}
    controls = {person["id"]: fleet_control(cfg, person, pins.get(person["id"]), rear_session, gateway_home, pins)
                for person in cfg["members"]}
    for person in cfg["members"]:
        agent_id = person["id"]
        home = homes[agent_id]
        harness = person["harness"]
        if person["role"] == "captain":
            # The captain's session root: its workspace above the checkouts, or where it was installed or pinned.
            workspace = roots[agent_id]["path"]
        else:
            # The rear admiral's reference checkout of the first repository, or the workspace its root is pinned in.
            workspace = rear_directory
        if harness["type"] == "opencode":
            pin = rear_session if person["role"] == "rear_admiral" else pins.get(agent_id)
            unit, backend, headers, database = render_engine(
                cfg, source, person, home, workspace, ports[agent_id], seed, documents[agent_id], pin,
                fleet_tools=bool(controls[agent_id]),
                limits=limits[agent_id], ownership=(owners.officer(agent_id), owners[VIEW].gid))
            databases.append(database)
            units.append(unit)
            engines.append(unit)
        else:
            backend = claude_backend(cfg, source, person, workspace, documents[agent_id])
            headers = {PROXY_KEY_ENV: cfg["proxy"]["key"]}
        registrations[agent_id], password = irc_agent(cfg, person, backend)
        environments[agent_id] = {**headers, **password}
    after = [f"{PREFIX}proxy.service", *engines]
    medical_after = []
    if cfg["irc"]["auth"] == "certificate":
        irc_certificates(cfg, owners, bundles)
    if cfg["irc"]["mode"] == "local":
        local_unit = render_irc(cfg, service_passwords, extra)
        units.append(local_unit)
        after.append(local_unit)
        medical_after.append(local_unit)
    units.extend(medical_units(cfg, extra, service_passwords, medical_after, provision=provision))
    groups = {}
    rear = cfg["members"][0]
    default_group = gateway_group(shared=gateway_account(rear)[0] != GATEWAY)
    for person in cfg["members"]:
        agent_id = person["id"]
        if person["crew"] and not pins.get(agent_id):
            # Joins the shared gateway once its root session is pinned (runtime.py commission), so the
            # gateway never serves it unpinned and keeps serving the rest of the fleet meanwhile.
            continue
        user, home = gateway_account(person)
        native = user != GATEWAY
        group = gateway_group(None if person is rear else agent_id) if native else default_group
        opts = groups.setdefault(group, {"user": user, "home": home, "irc": [], "environment": {}, "ready": [],
                                         "writable": [], "native": native})
        if native:
            # A Claude Agent SDK officer's gateway runs its tools, as its own user, as an engine does.
            opts["environment"].update(officer_tool_environment(cfg, person, home))
            opts["writable"].append(jobs_directory() / agent_id)
            if enrolled(cfg) or subspace_mcp_url(cfg):
                opts["writable"].append(officer_file_exports(person))
        # A Claude Agent SDK officer's own gateway runs its tools, so it takes the officer's limits, as an engine
        # does; the shared gateway has no cap (memory.SHARED_OPTIONS).
        opts["service"] = [JOB_LEDGER_READER, *memory.unit_options(limits[agent_id])] if native \
            else memory.SHARED_OPTIONS
        entry = irc_officer(cfg, source, person, registrations[agent_id])
        check_sign_in(entry, entry["server"])
        if control := controls[agent_id]:
            # The captain uses Stargate's fleet plugin. The socket directory belongs to the
            # gateway and admits only this captain's engine group; the evidence ledger is the gateway's alone.
            directory(STATE / "fleet-control", 0o711)
            directory(fleet_socket(agent_id).parent, 0o2750, owners.gateway, owners.officer(agent_id).gid)
            directory(gateway_home / "fleet-control", 0o2770, owners.gateway)
            entry.update(fleetControl=control, fleetChannels={"home": person["channel"],
                                                              "command": cfg["irc"]["commandChannel"]})
            if rear_session and irc_checkins(cfg, source):
                entry["checkInRear"] = rear["account"]
            opts["writable"].append(fleet_socket(agent_id).parent)
        opts["irc"].append(entry)
        opts["environment"].update(environments[agent_id])
        # The officer's own Slack bot joins the gateway that serves its IRC registration, on the same backend.
        bot, slack_environment = officer_slack_bot(person, registrations[agent_id], extra.get("slack", {}).get(agent_id))
        if bot:
            opts.setdefault("bots", []).append(bot)
            opts["environment"].update(slack_environment)
        if person["crew"]:
            opts["ready"].append(ready_marker(agent_id))

    # On a first install, publish the roster before writing anything a gateway could start.
    # An interrupted upgrade keeps its existing roster until the new units have been rendered.
    checks = [GatewayCheck(options["user"], str(ETC / f"{group}.json")) for group, options in groups.items()]
    roster = ETC / "gateway-checks.json"
    first = not os.path.lexists(roster)
    if first:
        write(roster, json_text(checks))
    checkout = source.path
    shared = any(check.primary and check.user == GATEWAY for check in checks)
    status_group = engineer_install.operator_status_group(STATE / "engineer-status", cfg, source,
                                                         owners.gateway if shared else None)
    for (group, options), check in zip(groups.items(), checks, strict=True):
        user, home, environment = options["user"], options["home"], options["environment"]
        data = home / ("gateway" if user != GATEWAY else "data")
        is_primary = check.primary
        settings = {"dataDirectory": str(data), "dashboard": is_primary, "irc": options["irc"]}
        writable = [home, *options["writable"]]
        if enrolled(cfg) and user == GATEWAY:
            # The gateway user's process holds every officer's key and opens each officer's socket.
            settings["subspaceAgents"] = subspace_agents_settings(cfg, gateway_home)
            writable.extend(sockets)
        if is_primary:
            # Slack and Teams keep their own sessions; a pinned root has one chat owner, the rear admiral's IRC.
            stakeholder_backend = {key: value for key, value in registrations[rear["id"]]["backend"].items()
                                   if key != "sessionID"}
            integrations, paths = stakeholder_settings(cfg, tokens, stakeholder_backend, user, data, environment,
                                                       quota_watch=install)
            settings.update(integrations)
            settings.update(quota_settings)
            writable.extend(paths)
            if install and collector_uid is None and (cfg["usageGuard"]["enabled"] or "quotaWatch" in settings):
                subprocess.run(
                    ["runuser", "-u", user, "--", str(APP / "lib/runtime.py"), "gateway-key"],
                    input=tokens["proxy-management-key"], text=True, check=True,
                )
            if install and cfg["usageGuard"]["enabled"]:
                settings["usageGuard"] = usage_guard_settings(cfg, gateway_home, collector_uid)
            if "usageGuard" in settings:
                directory(usage_guard_file().parent, 0o755, owners[user])
                writable.append(usage_guard_file().parent)
            dispatch, dispatch_env = agent_dispatch_settings(cfg, source)
            if dispatch:
                settings["agentDispatch"] = dispatch
                environment.update(dispatch_env)
            if monitoring := incident_monitoring_settings(cfg):
                settings["incidentMonitoring"] = monitoring
                environment.update(cfg["incidentMonitoringEnv"])
            dashboard_socket = data / "dashboard.sock"
            dashboard_user = user
            if cfg["stargate"]["api"]:
                settings["api"] = {
                    "listen": f"{LOOPBACK}:{cfg['stargate']['api']['port']}",
                    "allowedNetworks": ["127.0.0.0/8", "::1/128"], "fleetName": cfg["name"],
                    "corsOrigins": cfg["stargate"]["api"]["corsOrigins"],
                }
                if status_group is not None:
                    settings["api"]["engineer"] = True
                if source.has("pull_request_repositories") and (
                        repositories := pull_request_repositories(cfg, homes)):
                    settings["api"]["pullRequestRepositories"] = repositories
        if options.get("bots"):
            # Officers' own Slack bots, before the rear admiral's stakeholder bot when it has one.
            settings["bots"] = [*options["bots"], *settings.get("bots", [])]
        name = "stargate" if is_primary else f"stargate-{group}"
        config_path = save_settings(name, settings, user)
        runtime_path = save_settings(group, {
            "environment": environment, "config": str(config_path),
            "entrypoint": str(source.entry),
            "bun": str(source.bun),
        }, user)
        write(fleet_sections.next_launch_path(runtime_path), json_text({"entrypoint": str(source.entry)}), 0o644)
        units.append(serve_unit(
            group, "Stargate fleet gateway", " ".join(gateway_unit_argv(APP, runtime_path)), user, after,
            pre_start=" ".join(launch_record_command(APP, checkout)),
            user_paths=writable, unit_options=[*(f"ConditionPathExists={path}" for path in options["ready"]),
                                               f"ConditionPathExists=|!{restart_record()}",
                                               f"ConditionPathExists=|{restart_permit()}"],
            toolchain=not options["native"], service_options=options["service"],
        ))
        require(units[-1] == check.unit, "The rendered gateway unit does not match its settings.")
    if not first:
        write(roster, json_text(checks))
    dash = cfg["dashboard"]
    bind = dash["bind"]
    units.append(serve_unit("dashboard", "Stargate dashboard",
                            f"{APP}/lib/dashboard.py {bind} {dash['port']} {dashboard_socket}", dashboard_user,
                            [gateway_unit()]))
    if cfg["agentsview"]["enabled"]:
        claude_sources = []
        for person in cfg["members"] if officer_history_enabled(cfg) else ():
            agent_id = person["id"]
            home = homes[agent_id]
            if person["harness"]["type"] == "claude-sdk" or (home / "gateway").is_dir():
                folders = STATE / "sessions" / agent_id
                directory(folders, 0o2750, f"ss-{agent_id}", VIEW)
                destination = folders / "claude-projects"
                directory(destination, 0o2750, f"ss-{agent_id}", VIEW)
                claude_sources.append(destination)
                units.extend(claude_history_units(person, home, destination))
        units.extend(render_view(cfg, databases, claude_sources, STATE / "view"))
    else:
        for name in ("agentsview-postgres.env", "agentsview-reader.env", "agentsview-reader.toml"):
            (ETC / name).unlink(missing_ok=True)
    previews = render_mockups(cfg, source, provision=provision, owners=owners)
    units.extend(previews)
    replaced = []
    if install:
        users = FirewallUsers(**roles, collector=PROXY if collector_uid is not None else None)
        admit = None if request_stage is None else (lambda hosts: engineer_admission.check_rendered(
            request_stage, hosts, engineer_grant.PATH, accounts=accounts))
        hosts, operators = resolve_hosts(cfg, accounts=accounts, services=owners.uids(), admit=admit)
        replaced = web.migrate(ETC, SYSTEMD)
        units.extend(render_web(cfg, ports, seed, tokens, [*previews, *engines, *nett_units[-1:]], owners=owners, sites=sites))
        units.insert(0, render_firewall(cfg, ports, hosts, operators, users))
    else:
        # Checkout changes keep the installed listeners and network policy.
        if web_unit in previous_units:
            units.append(web_unit)
        units.insert(0, f"{PREFIX}firewall.service")
    write(ETC / "toolchains.toml", toolchains.mise_config(cfg["toolchains"]), 0o644)
    install_toolchains(cfg, homes, restore=restore)
    units.extend(maintenance_units(cfg))
    units.append(resume_unit())
    units.extend(engineer_units(cfg, service_passwords, units, checkout, status_group=status_group))
    if status_group is not None:
        engineer_install.grant_status(STATE / "engineer-status", status_group)
    record_units(units, previous_units, replaced)
    publish_ready(pins)



def record_units(units, previous_units, replaced):
    """Publish the installer roster (UNITS and RETIRED_UNITS) without losing coverage of a unit moving from either list
    to the other."""
    retired = (set(fleet_sections.decode_unit_list(RETIRED_UNITS.read_bytes().decode("utf-8"))[0])
               if RETIRED_UNITS.exists() else set())
    removed = (retired | set(previous_units) | set(replaced)) - set(units)
    # Keep old retirees until units takes over their coverage; record new retirees before units can drop them.
    publish_list(RETIRED_UNITS, sorted(retired | removed) or None)
    publish_list(UNITS, units)
    publish_list(RETIRED_UNITS, sorted(removed) or None)


def publish_list(path, names):
    """Publish a unit list durably. None removes an optional list; an empty sequence writes an empty list."""
    if names is None:
        path.unlink(missing_ok=True)
    else:
        write(path, fleet_sections.encode_unit_list(names), durable=True)


def commission(prune, existing=False, *, restart_marker=None, stage=None, prepared_stage=None, restore=False):
    """Pin every crew-hosting captain's root session on its running engine; re-render once if any is new.

    With existing, only reconcile already pinned roots on engines that answer now, so a changed policy
    reaches the session before the gateway restarts with it. That pass is best effort and renders nothing.

    With restore (install.sh upgrade --restore), the re-render reads no repository's URL and does not repeat the
    install's report, and a captain whose session fails is a warning, not a failure: the gateway serves the others,
    and the checks after the restore decide its outcome. Any other failure still stops it.
    """
    inputs = ETC if stage is None else stage
    if prepared_stage is not None:
        prepared, cfg = prepared_configuration(prepared_stage)
        stargate = stargate_features(prepared.generation)
    else:
        prepared = None
        config = (read_json(inputs / "fleet.json", private=True) if stage is None
                  else read_staged_json(stage / "fleet.json", owner=engineer_grant.OWNER))
        cfg = validate(config, read_json(inputs / "secrets.json", private=True))
        stargate = stargate_features(applied_stargate())
    flint = cfg["screenshots"] and screenshots.flint_ready(screenshots.pins())
    pinned, failed = [], []
    for person in cfg["members"]:
        # Captains with crew, and the rear admiral while agent dispatch is on (captains name its root).
        rear = person["role"] == "rear_admiral"
        if not (person["crew"] or rear and rear_root(cfg)):
            continue
        store = sessions.SessionRecord(SESSIONS, person["id"])
        try:
            if existing and not (store.load() or {}).get("confirmed"):
                continue
            settings = read_json(ETC / f"engine-{person['id']}.json")
            harness = person["harness"]
            client = sessions.OpenCode(f"http://{LOOPBACK}:{settings['port']}", settings["environment"]["OPENCODE_PASSWORD"])
            expected = {
                "directory": settings["directory"], "title": f"{cfg['slug']}/{person['id']}",
                "crew": [worker["id"] for worker in person["crew"]],
                "model": session_model(harness),
                "permissions": (harness_permissions if rear else captain_permissions)(cfg, stargate, person, flint=flint),
            }
            if person["crew"]:
                # Stargate's crew state names the first repository's checkout as the default project, whether
                # the root works there or in the workspace above it, so the record keeps it fixed too.
                expected["project"] = str(STATE / "agents" / person["id"] / "workspace" / next(iter(cfg["repositories"])))
            if existing:
                _, new = sessions.ensure(client, store, expected, wait=lambda c, i: sessions.wait_until_ready(c, i, 2),
                                         notice=lambda _text: None)
            else:
                _, new = sessions.ensure(client, store, expected)
        except (Invalid, sessions.SessionError) as error:
            if not existing:
                # Keep going: one captain's failure must not hold back the others' pins.
                failed.append((f"{'Rear admiral' if rear else 'Captain'} {person['id']}", error))
            continue
        except sessions.ENGINE_FAILURES as error:
            # In a restore, an engine that stops answering mid-pin (a stuck checkout) is that captain's failure too;
            # a reserved ID stays pending for the next run. Elsewhere it stops the run, as it always has.
            if not restore:
                raise
            if not existing:
                failed.append((f"{'Rear admiral' if rear else 'Captain'} {person['id']}", error))
            continue
        if new:
            pinned.append(person["id"])
    if pinned:
        if prepared is not None:
            extra, bundles = prepared.extra(), prepared.irc_bundles(cfg)
        else:
            extra = read_protected_cache(inputs / "extra-secrets.json", missing_ok=False)
            bundles = effective_irc_bundles(cfg, {}, generate_missing=True)
        render(cfg, extra, stargate, prune, install=False, bundles=bundles,
               **({"restore": True, "restore_report": False} if restore else {}))
        if restart_marker is not None:
            restart_marker.touch()
        print(f"Pinned the root session of {', '.join(pinned)}. Fleet services restart to load the new pins.")
    if restore:
        # One fixed line each: the error may quote what the officer's engine or checkout said.
        for who, _ in failed:
            print(f"subspace-fleet: warning: the restore could not pin {who}'s root session; the gateway serves the "
                  "rest of the fleet.", file=sys.stderr)
        return
    require(not failed, " ".join(f"{who}: {error}" for who, error in failed) + " The gateway keeps serving the rest "
            "of the fleet without unpinned captains. Fix the cause and run the installer again.")


def engine(path, attach=False):
    settings = read_json(path)
    environment = settings["environment"]
    if "MISE_DATA_DIR" not in environment:
        # Settings rendered before officers had a tool environment of their own.
        environment = {**TOOL_ENV, "PATH": FLEET_PATH, **environment}
    env = {**os.environ, **environment}
    if attach:
        # The TUI only talks to the engine, which runs the tools; the private TMPDIR is the engine's.
        env.pop("TMPDIR", None)
    elif "TMPDIR" in settings["environment"]:
        # Only the configured officer directory is ours to create or chmod.
        toolchains.private_tmp(env["TMPDIR"])
    os.umask(0o027)
    os.chdir(settings["directory"])
    binary = str(APP / "bin/opencode")
    port = str(settings["port"])
    if attach:
        os.execvpe("tmux", ["tmux", "new-session", "-A", "-s", settings["slug"],
                            binary, "--server", f"http://{LOOPBACK}:{port}"], env)
    os.execve(binary, [binary, "serve", "--hostname", LOOPBACK, "--port", port], env)


def share_database(path):
    settings = read_json(path)
    database = Path(settings["environment"]["OPENCODE_DB"])
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        try:
            with socket.create_connection((LOOPBACK, settings["port"]), timeout=1):
                if database.is_file():
                    break
        except OSError:
            pass
        time.sleep(0.2)
    else:
        raise Invalid("OpenCode did not initialise its session database.")

    for suffix in ("", "-wal", "-shm"):
        file = database.with_name(database.name + suffix)
        try:
            fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW)
        except FileNotFoundError:
            continue
        with os.fdopen(fd, "rb") as stream:
            os.fchmod(stream.fileno(), 0o640)


def toml_statements(text):
    """Each table header or key/value pair in valid TOML text, as its parsed form, start, end and whether it is a
    header. A statement ends at the first line end where it parses on its own, so a "[" or "dirs =" inside a string
    or an array is never taken for one, however the file is indented or its keys quoted. Blank and comment lines
    parse to nothing and are skipped."""
    import tomllib

    start = 0
    for line_end in re.finditer(r"\n|\Z", text):
        try:
            parsed = tomllib.loads(text[start:line_end.end()])
        except tomllib.TOMLDecodeError:
            continue
        if parsed:
            yield parsed, start, line_end.end(), text[start:line_end.end()].lstrip().startswith("[")
        start = line_end.end()


def configure_view(destination, desired):
    import tomllib

    expected = tomllib.loads(desired)["agents"]
    previous_text = destination.read_text() if destination.is_file() and not destination.is_symlink() else ""
    if not previous_text:
        write_private(destination, desired.encode())
        return
    current = tomllib.loads(previous_text).get("agents", {})
    updated = previous_text.rstrip() + "\n"
    for provider, values in expected.items():
        dirs = values["dirs"]
        if current.get(provider, {}).get("dirs") == dirs:
            continue
        # The table is found by what its header parses to, not how it is written: AgentsView writes the whole file
        # back when it first starts, through a TOML encoder that indents nested tables ("  [agents.opencode]").
        found = list(toml_statements(updated))
        headers = [index for index, (*_, header) in enumerate(found) if header]
        table = next((index for index in headers if found[index][0] == {"agents": {provider: {}}}), None)
        if table is None:
            require(provider not in current, f"Update the custom [agents.{provider}] dirs to match the fleet sources.")
            updated += "\n" + agentsview.source_config(provider, dirs)
            continue
        following = next((index for index in headers if index > table), len(found))
        pair = next((statement for statement in found[table + 1:following] if statement[0].keys() == {"dirs"}), None)
        if pair is None:
            start = end = found[table][2]
        else:
            _, start, end, _ = pair
        indent = re.match(r"[ \t]*", updated[start:end])[0]
        updated = updated[:start] + f"{indent}dirs = {json.dumps(dirs)}\n" + updated[end:]
    if updated != previous_text:
        managed = tomllib.loads(updated)["agents"]
        require(all(managed[name]["dirs"] == values["dirs"] for name, values in expected.items()),
                "Could not update the AgentsView source directories.")
        write_private(destination, updated.encode())


def reader_config(source):
    # The reader copies the vector tables only. It has its own runtime, auth and PostgreSQL settings.
    content = source.read_text() if not source.is_symlink() else ""
    headers = [(parsed, start) for parsed, start, _, header in toml_statements(content) if header]
    ends = [start for _, start in headers[1:]] + [len(content)]
    return "".join(content[start:end] for (parsed, start), end in zip(headers, ends) if "vector" in parsed)


def history_read(port):
    url = os.environ["AGENTSVIEW_PG_URL"]
    agentsview.check_reader(url, archive=True)
    os.environ["AGENTSVIEW_PG_URL"] = agentsview.read_only_url(url)
    config = Path(os.environ["AGENTSVIEW_DATA_DIR"]) / "config.toml"
    write_private(config, (ETC / "agentsview-reader.toml").read_bytes())
    binary = str(APP / "bin/agentsview")
    os.execv(binary, [binary, "replica", "pg", "serve", *agentsview.VIEW_FLAGS.split(), "--port", port])

def view_config(source, destination):
    configure_view(Path(destination), Path(source).read_text())


def gateway(path, verb):
    settings = read_json(path)
    env = {**os.environ, **settings["environment"]}
    if "TMPDIR" in settings["environment"]:
        # A Claude Agent SDK officer's gateway: its private TMPDIR is made in the service's own /tmp.
        if verb[:1] == ["start"]:
            toolchains.private_tmp(env["TMPDIR"])
        else:
            env.pop("TMPDIR")
    bun = settings.get("bun", str(APP / "bin/bun"))
    args = [bun, settings["entrypoint"], *verb, "--config", settings["config"]]
    os.execve(bun, args, env)


def gateway_key():
    key = sys.stdin.buffer.read(257)
    write_private(Path.home() / QUOTA_MANAGEMENT_KEY, key)


def compose(args):
    directory = ETC / "irc"
    source = Path((directory / "source").read_text().strip())
    opts = [
        "docker", "compose", "--project-name", "subspace-fleet-irc", "--project-directory", str(source),
        "--env-file", str(directory / "compose.env"), "-f", str(source / "compose.yaml"),
        "-f", str(directory / "override.json"),
    ]
    if args == ["up"]:
        args = ["up", "--detach", "--wait", "--wait-timeout", "240", "--build"]
    env = {key: value for key, value in os.environ.items() if not key.startswith(("IRC_", "COMPOSE_"))}
    os.execvpe("docker", [*opts, *args], env)


@dataclass(frozen=True)
class InstallInputs:
    keys: dict
    extra: dict
    bundles: dict
    site_files: dict


def host_inputs(cfg, directory, saved_config, prune, *, preparing):
    cache = ETC / "extra-secrets.json"
    previous = read_or_defer("prepare" if preparing else "plan", read_protected_cache, cache)
    deferred = previous is DEFERRED
    if deferred:
        previous = {}
    if saved_config and directory is None:
        print("subspace-fleet: no secrets directory supplied. Keeping installed credentials.", file=sys.stderr)
    saved_people = []
    if saved_config and not prune:
        saved_people = [saved_config["rearAdmiral"], *saved_config["captains"]]
    if saved_config and previous and "slack" not in previous:
        tokens = previous.get("tokens", {})
        previous["slack"] = {saved_config["rearAdmiral"]["id"]: {
            name: tokens.pop(name) for name in ("slack-app-token", "slack-bot-token") if name in tokens
        }}
    keys = app_keys(cfg["members"], directory, saved_people)
    extra = extra_snapshot(cfg, directory, previous, prune, installed=saved_config, deferred=deferred)
    bundles = effective_irc_bundles(cfg, irc_bundles(cfg, directory), generate_missing=preparing)
    # The sites' certificates, keys and tokens, and this host's addresses and ports, before anything changes.
    site_files = web.site_files(cfg["sites"], directory, ETC / web.SECRETS)
    web.check_files(cfg["sites"], site_files)
    return InstallInputs(keys, extra, bundles, site_files)


class HostPreflight:
    check_files = True

    @staticmethod
    def snapshot(stage, config):
        snapshot_file_inputs(stage, config)

    @staticmethod
    def listeners(sites):
        web.check_listeners(sites)

    @staticmethod
    def credentials(cfg, options, saved, preparing):
        return host_inputs(cfg, options.secrets_dir, saved, options.prune == "true", preparing=preparing)


class PairPreflight:
    """The offline compatibility fixture has no host credentials or site addresses."""
    check_files = False

    def __init__(self, options):
        from engineer_pair_stage import PAIR_MARKER
        require(options.offline and options.no_systemd and options.secrets_dir is None and PAIR_MARKER.is_dir(),
                "--fixture-host is only for the Engineer's isolated offline plan without a secrets directory.")

    def snapshot(self, stage, config):
        print("Not verified in the pair sandbox: host files, certificates, site listeners and service credentials. "
              "The installer checks them on the fleet VM.")

    def listeners(self, sites):
        pass

    def credentials(self, cfg, options, saved, preparing):
        return None


def collect_install_inputs(cfg, options, saved, host, *, preparing):
    inputs = host.credentials(cfg, options, saved, preparing)
    offline = options.offline
    # An offline plan reaches nothing: what needs the network is named as left to the real run.
    unverified = []
    if cfg["irc"]["mode"] == "remote" and cfg["irc"]["auditChannel"]:
        if offline:
            unverified.append(f"Fleet Audit's channel modes on {cfg['irc']['host']}")
        else:
            check_remote_audit(cfg, audit_signer(cfg, inputs.bundles, installed=options.audit_identity == "installed"))
    for person in cfg["members"]:
        check_sign_in(irc_agent(cfg, person, {})[0], cfg["irc"])
    # The real run would stop before it clones anything, so the dry run stops too, saying how to go on. An offline
    # plan cannot reach them: it says which it left unverified, which is not the same as unreadable.
    if getattr(options, "restore", False):
        # A restore reads no repository's URL and clones none it has not got (reconcile_workspaces).
        if repositories := unverified_repositories(cfg):
            print(f"A restore leaves {', '.join(repositories)} unchecked: it clones no repository it has not got.")
    elif not offline:
        unreadable = unreadable_repositories(cfg)
        require(not unreadable, unreadable_message(unreadable))
    elif repositories := unverified_repositories(cfg):
        unverified.append(f"whether Git can read {', '.join(repositories)} without credentials")
    for item in unverified:
        print(f"Not verified offline: {item}. The real run checks before it changes anything.")
    # Officers whose model no signed-in account serves would stay silent, so both runs stop.
    accounts = proxy_accounts()
    unserved = unserved_models(cfg, accounts)
    if unserved:
        raise Invalid(unserved_message(unserved, accounts))
    return inputs


def write_prepare_stage(stage, cfg, config, private, inputs):
    keys, extra, bundles, site_files = inputs.keys, inputs.extra, inputs.bundles, inputs.site_files
    if cfg["irc"]["mode"] == "local":
        config["irc"].setdefault("fleetAudit", cfg["irc"]["auditChannel"] is not None)
    web.persist_stargate_read(config.get("sites") or [], cfg["sites"])
    for name, value in (("fleet.json", config), ("secrets.json", private), ("extra-secrets.json", extra)):
        write_private(stage / name, json_text(value).encode())
    for member_id, key in keys.items():
        checked = subprocess.run(["openssl", "rsa", "-passin", "pass:", "-noout", "-check"], input=key,
                                 capture_output=True, text=True, timeout=30)
        require(checked.returncode == 0, f"Invalid RSA private key for {member_id}.")
        directory = stage / "github-apps" / member_id
        directory.mkdir(mode=0o700, parents=True)
        write_private(directory / "github-app.pem", key.encode())
    # fleet.json's systemPackages, validated as Debian package names, which install.sh installs with apt.
    (stage / "system-packages").write_text("".join(f"{name}\n" for name in cfg["systemPackages"]))
    # The base screenshot tools' packages for this distribution, unless screenshots are off.
    wanted = screenshots.packages(screenshots.pins(), screenshots.release()) if cfg["screenshots"] else []
    (stage / "screenshot-packages").write_text("".join(f"{name}\n" for name in wanted))
    if not cfg["agentsview"]["enabled"]:
        (stage / "skip-agentsview").touch()
    if not web.enabled(cfg):
        (stage / "skip-caddy").touch()
    # Every file the sites name, which install.sh makes the whole of /etc/subspace-fleet/sites/.
    for name, contents in site_files.items():
        (stage / web.SECRETS).mkdir(mode=0o700, exist_ok=True)
        write_private(stage / web.SECRETS / name, contents)
    if not cfg["impeccable"] or len(cfg["members"]) == 1:
        (stage / "skip-impeccable").touch()
    sources = [cfg["irc"]["mode"]]
    if cfg["irc"]["mode"] == "local":
        sources.extend(cfg["irc"]["compose"][key] for key in ("repo", "ref"))
    (stage / "sources").write_text("\n".join(sources) + "\n")
    # Render installs these bytes directly, without resolving the live certificate paths again.
    for member_id, bundle in bundles.items():
        (stage / "irc-certs").mkdir(mode=0o700, exist_ok=True)
        write_private(stage / "irc-certs" / f"{member_id}.pem", bundle.encode("ascii"))


def captain_merge_lines(cfg, source):
    """The plan's lines for captain squash merges; a named target on a Stargate without merge_target is ignored."""
    lines = []
    if repos := cfg["captainMergeRepositories"]:
        lines.append(f"Captain squash merges enabled for {', '.join(repos)}. "
                     "Each captain needs a GitHub App with Contents write.")
    for repo, branch in cfg["captainMergeTargets"].items():
        lines.append(f"Captain squash merges enabled for {repo} into {branch}. "
                     "Each captain needs a GitHub App with Contents write." if source.has("merge_target") else
                     f"Captain squash merges for {repo} into {branch} are configured, but this Stargate ignores "
                     "captainMergeTargets, so captains cannot merge there.")
    return lines


def peer_merge_rule(cfg, source):
    """The selected Stargate's merge rule as a line of its own, for a fleet whose captains merge and a Stargate with
    peer_merge (stargate#496, #497); else None."""
    if (cfg["captainMergeRepositories"] or cfg["captainMergeTargets"]) and source.has("peer_merge"):
        return ("Captain squash merges: a captain can merge only another captain's pull request, or one from a "
                "trusted App in githubPolicy.peerMergeAuthors. Stargate no longer checks for a human approval, so "
                "require reviews in GitHub's branch rules if a person must approve.")
    return None


def print_plan(cfg, saved_config, bundles, source, managed):
    count = sum(len(person["crew"]) for person in cfg["members"])
    print(f"Fleet {cfg['slug']} has {len(cfg['members']) - 1} captains, {count} crew and one rear admiral. "
          f"IRC mode is {cfg['irc']['mode']}. Crew run as their captain and have no IRC accounts.")
    print(models_line(cfg))
    print(f"AgentsView: {'on' if cfg['agentsview']['enabled'] else 'off'}.")
    if cfg["usageGuard"]["enabled"] and saved_config and "usageGuard" not in saved_config:
        print("This upgrade enables the usage guard. Pass --no-usage-guard in guided setup to keep it off.")
    print(usage_guard_line(cfg["usageGuard"], cfg["members"][0]))
    for line in names_plan(cfg):
        print(line)
    print(f"Standard IRC channels: {' '.join(cfg['irc']['channels'])} (Starbase, fleet command, then one "
          "ship channel per captain)." + ("" if cfg["irc"]["mode"] == "local" else
                                           " On a remote server the officers create them by joining, so they "
                                           "need no registration; registering them with ChanServ is optional "
                                           "and keeps their topic and modes when they empty. Only a server "
                                           "that lets operators alone create channels needs them created "
                                           "first."))
    if audit := cfg["irc"]["auditChannel"]:
        print(f"Fleet Audit: on ({audit})." + (" Seeded as a private channel." if cfg["irc"]["mode"] == "local"
              else " Register it as private and grant the officer accounts access before applying."))
    else:
        print("Fleet Audit: off.")
    if cfg["captainPeerMessages"]:
        count = sum(bool(person["crew"]) for person in cfg["members"][1:])
        print(f"Captain peer messages requested for {count} crew-hosting captains. "
              "Routes become available once two or more are pinned.")
    if issue_dispatch_enabled(cfg):
        dispatch = cfg["agentDispatch"]
        print(f"Agent dispatch is on: the rear admiral checks {cfg['api']['url']} every "
              f"{dispatch['pollIntervalSeconds']} seconds as its own API agent and offers issues in "
              f"{cfg['irc']['commandChannel']}.")
    else:
        print("Agent dispatch is off.")
    if (cfg["agentDispatch"] or {}).get("decisionOutcomeDms"):
        print("Decision outcome DMs are on for recording captains.")
    if enrolled(cfg):
        print(f"Subspace API at {cfg['api']['origin']}: each officer enrols its own key through "
              "Stargate and uses its signing proxy. No administrator token is kept in the fleet configuration.")
    elif cfg["api"]:
        address = fleet_records.fleet_api_address(cfg)
        print(f"The Subspace API will record the fleet's Stargate Fleet API at {address}." if address else
              "Stargate's Fleet API is off, so the Subspace API will record no Fleet API address.")
    if not cfg["repositories"] and len(cfg["members"]) > 1:
        print("No repositories are configured, so captains have no crew: crew work in Git worktrees of "
              "their captain's checkouts.")
    for line in session_root_lines(cfg):
        print(line)
    for line in slack_plan(cfg):
        print(line)
    if line := captain_tools_line(cfg):
        print(line)
    for line in captain_merge_lines(cfg, source):
        print(line)
    if rule := peer_merge_rule(cfg, source):
        print(rule)
    for repo, authors in cfg.get("peerMergeAuthors", {}).items():
        print(f"Trusted remote captain Apps for {repo}: {', '.join(author['app'] for author in authors)}.")
    for person in cfg["members"]:
        if repos := person.get("signedPublicationRepos"):
            print(f"Signed crew publication for {person['id']} in {', '.join(repos.values())}. "
                  "The App credential helper uses read-only Git access in those repositories.")
    if repos := cfg["workflowRepositories"]:
        print(f"Workflow file pushes enabled for {', '.join(repos)}. Each GitHub App installation that "
              "pushes there needs the Workflows permission approved.")
    if checkout := cfg.get("fleetCheckout"):
        print(f"Initiative repository checkouts use {checkout['defaultRepository']} as the explicit default "
              f"and apply additions during {checkout['calendar']} when the fleet reports idle.")
    for line in policy_lines(cfg, source):
        print(line)
    for line in toolchain_plan(cfg):
        print(line)
    for line in screenshots.plan_lines(cfg["screenshots"], screenshots.pins(), screenshots.release()):
        print(line)
    preview = cfg["mockupPreviews"]
    if mockups.local(preview):
        print(f"Captain previews: Caddy on loopback port {preview['port']}; links use {mockups.address(preview)}.")
    elif preview["enabled"]:
        print(f"Captain previews: Cloudflare Access at {mockups.address(preview)}.")
    else:
        print("Captain previews are off.")
    if options := cfg["officerCode"]:
        names = ", ".join(route["url"] for route in officer_code.roster(options, cfg["members"]).values())
        print(f"OfficerCode serves {names} on {options['address']}:443.")
    for line in web.plan_lines(cfg["sites"]):
        print(line)
    if access := cfg.get("nettAccess"):
        print(f"NETT access on {access['origin']}/nett-access/ for {len(access['profiles'])} officer(s).")
    print("Captain Impeccable skill is " + ("on." if cfg["impeccable"] else "off."))
    for line in memory_lines(cfg, managed=managed):
        print(line)
    print("\n".join(irc_sign_in(cfg, bundles, installed=False)))


@dataclass(frozen=True)
class PlanResult:
    teams_user: str | None
    crew: tuple
    api_site: bool
    web: bool
    history: bool

    def wire(self):
        return {"teamsUser": self.teams_user, "crew": list(self.crew), "apiSite": self.api_site,
                "web": self.web, "history": self.history}

    @classmethod
    def parse(cls, raw):
        try:
            require(isinstance(raw, dict) and set(raw) == {"teamsUser", "crew", "apiSite", "web", "history"},
                    "The installer plan result is incomplete or invalid.")
            user, crew, api_site, enabled, history = (raw[name] for name in ("teamsUser", "crew", "apiSite", "web", "history"))
            require((user is None or isinstance(user, str) and bool(re.fullmatch(r"[a-z][a-z0-9-]*", user)))
                    and type(enabled) is bool and type(history) is bool and isinstance(crew, list)
                    and type(api_site) is bool, "The installer plan result has invalid values.")
            for person in crew:
                require(set(person) == {"name", "crew"} and isinstance(person["name"], str)
                        and isinstance(person["crew"], list) and all(set(worker) == {"id", "name", "slot"}
                        and all(isinstance(worker[key], str) for key in worker) for worker in person["crew"]),
                        "The installer plan result has invalid crew.")
            return cls(user, tuple(crew), api_site, enabled, history)
        except (KeyError, TypeError) as error:
            raise Invalid("The installer plan result is invalid.") from error


def plan_result(cfg):
    rear, *captains = cfg["members"]
    return PlanResult(gateway_account(rear)[0] if cfg["integrations"]["teams"] else None,
                      tuple({"name": p["name"], "crew": [{key: worker[key] for key in ("id", "name", "slot")}
                             for worker in p["crew"]]} for p in captains if p["crew"]),
                      web.UPSTREAMS["api"] in web.services(cfg["sites"]),
                      web.enabled(cfg), bool(officer_history_enabled(cfg)))


@dataclass(frozen=True)
class PreparedInstall:
    """prepare's record of the run it prepared: its Stargate source (a candidate in the stage, or the verified
    generation it reuses), its plan, the repositories it checked against their ID reservations, and once published
    the generation publish-stargate selected, which render alone uses."""
    directory: Path
    source: stargate_source_tools.PreparedStargate
    plan: PlanResult
    required_late: tuple[str, ...]
    checkout_rows: tuple[dict, ...]
    baseline: dict
    repositories: dict
    generation: Path | None

    def selected(self):
        """The Stargate source this run installs: once published, the generation publish-stargate selected; until
        then prepare's candidate or the verified generation it reuses."""
        return self.source if self.generation is None else replace(self.source, path=self.generation)

    def wire(self):
        return {"source": self.source.wire(), "plan": self.plan.wire(), "requiredLate": list(self.required_late),
                "generation": None if self.generation is None else str(self.generation),
                "checkoutRows": list(self.checkout_rows), "baseline": self.baseline,
                "repositories": self.repositories}

    def config(self):
        return read_json(self.directory / "fleet.json", private=True)

    def secrets(self):
        return read_json(self.directory / "secrets.json", private=True)

    def extra(self):
        return read_json(self.directory / "extra-secrets.json", private=True)

    def irc_bundle(self, member):
        return read_irc_bundle(self.irc_bundle_path(member))

    def irc_bundle_path(self, member):
        return self.directory / "irc-certs" / f"{member}.pem"

    def irc_bundles(self, cfg):
        if cfg["irc"]["auth"] != "certificate":
            return {}
        bundles = {person["id"]: self.irc_bundle(person["id"]) for person in cfg["members"]}
        require(all(bundles.values()), "A prepared IRC certificate bundle is missing. Prepare the install again.")
        return bundles

    @property
    def late_path(self):
        return self.directory / "late.json"

    @staticmethod
    def generation_of(pin, path):
        """Whether path is a generation of pin's repository and commit under the installed sources."""
        base = stargate_source_tools.checkout_path(APP, pin["repo"], pin["ref"])
        return not path.is_symlink() and path.parent == base.parent and path.name.startswith(base.name + "-")

    @classmethod
    def parse(cls, directory):
        """Read the private stage's handoff, which names its exact candidate or a generation pinned by prepare."""
        owner = directory.lstat()
        require(stat.S_ISDIR(owner.st_mode) and owner.st_uid == os.geteuid() and not owner.st_mode & 0o077,
                "The prepared install must be in a private installer directory.")
        raw = read_json(directory / "prepared.json", private=True)
        require(isinstance(raw, dict) and set(raw) == {"source", "plan", "generation", "requiredLate", "checkoutRows",
                                                       "baseline", "repositories"}
                and isinstance(raw["repositories"], dict) and isinstance(raw["baseline"], dict),
                "Invalid prepared install record.")
        source = stargate_source_tools.PreparedStargate.parse(raw["source"])
        require(source.path == directory / "stargate" or cls.generation_of(source.pin(), source.path),
                "Prepared Stargate path is not a candidate or verified generation.")
        generation = raw["generation"]
        require(generation is None or isinstance(generation, str) and cls.generation_of(source.pin(), Path(generation)),
                "Invalid published Stargate generation.")
        required = raw["requiredLate"]
        require(isinstance(required, list) and all(isinstance(key, str) and key in LATE_VALUES for key in required),
                "Invalid required late installer values.")
        rows = raw["checkoutRows"]
        require(isinstance(rows, list) and all(isinstance(row, dict) for row in rows), "Invalid prepared checkout rows.")
        return cls(directory, source, PlanResult.parse(raw["plan"]), tuple(required), tuple(rows), raw["baseline"],
                   raw["repositories"], None if generation is None else Path(generation))

    def record(self):
        write_private(self.directory / "prepared.json", json_text(self.wire()).encode())


IRC_FILES = "irc-files"
RENDER_FILES = "render-files"
CREDENTIAL_FAMILIES = (IRC_FILES, RENDER_FILES)


def irc_tls_paths(config):
    """The IRC files render reads, as {key: the section that names it}: the CA for local or remote IRC, and the
    local server's certificate, key and API hook token."""
    require(isinstance(config, dict), "fleet must be an object.")
    irc = config.get("irc", {})
    require(isinstance(irc, dict), "irc must be an object.")
    compose = irc.get("compose", {}) if irc.get("mode") == "local" else {}
    require(isinstance(compose, dict), "irc.compose must be an object.")
    return {key: block for key, block in (("caFile", irc), ("tlsCert", compose), ("tlsKey", compose),
                                        ("localApiIrcHook", compose)) if key in block}


def cloudflare_preview_inputs(config):
    previews = config.get("mockupPreviews")
    return (isinstance(previews, dict) and previews.get("enabled", True) is True
            and bool(config.get("captains", True))
            and mockups.cloudflare(previews))


class PreparedFile(NamedTuple):
    """An external file a fleet.json field names, which prepare snapshots into its stage: the field (key) in its
    section (block), where in the stage the snapshot goes (relative), how messages name it (label), whether it must
    be root's own private file (root_owned), and whether a unit reads it after render, from its installed copy
    (outlives_render)."""
    key: str
    block: dict
    relative: Path
    label: str
    root_owned: bool = False
    outlives_render: bool = False


def prepared_file_paths(config):
    """The external file fields (PreparedFile), used at every rebase boundary."""
    for key, block in irc_tls_paths(config).items():
        yield PreparedFile(key, block, Path(IRC_FILES) / key, f"irc.{key}")
    officer = config.get("officerCode")
    if isinstance(officer, dict):
        for key in ("tlsCertificate", "tlsPrivateKey"):
            if key in officer:
                yield PreparedFile(key, officer, Path(RENDER_FILES) / key, key)
    if cloudflare_preview_inputs(config) and "cloudflareCredentialsFile" in config["mockupPreviews"]:
        key = "cloudflareCredentialsFile"
        yield PreparedFile(key, config["mockupPreviews"], Path(RENDER_FILES) / key, key, root_owned=True,
                           outlives_render=True)


def rebase_submitted(config, resolve):
    """Set each raw input path from a resolver of its PreparedFile."""
    for file in prepared_file_paths(config):
        file.block[file.key] = str(resolve(file))
    return config


def rebase(config, root, *, unit_root=None):
    """Point inputs at root. Only a file that outlives render (systemd's credential) is named at unit_root."""
    return rebase_submitted(config, lambda file: (
        unit_root if unit_root is not None and file.outlives_render else root) / file.relative)


def local_irc_hook_token(path):
    """The local API IRC hook token in the file at path, as render installs it, or Invalid."""
    token = Path(path).read_text().strip()
    require(re.fullmatch(r"[0-9a-f]{48}", token), "The local API IRC hook token is invalid.")
    return token


# The snapshots render parses, each checked by the same parser as prepare takes it.
SNAPSHOT_PARSERS = {"localApiIrcHook": local_irc_hook_token}


def snapshot_file_inputs(stage, config):
    """Capture before preflight. Prepared config and render always name these stage-owned bytes."""
    for file in prepared_file_paths(config):
        path = Path(absolute_file(file.block[file.key], file.label))
        snapshot = stage / file.relative
        snapshot.parent.mkdir(mode=0o700, exist_ok=True)
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK), "rb") as stream:
            info = os.fstat(stream.fileno())
            require(stat.S_ISREG(info.st_mode), f"{file.label} must name a regular file.")
            require(not file.root_owned or info.st_uid == 0 and info.st_mode & 0o077 == 0,
                    "The Cloudflare publisher credential must be root-owned and private (chmod 600).")
            write_private(snapshot, stream.read())
        if parse := SNAPSHOT_PARSERS.get(file.key):
            parse(snapshot)
    if isinstance(previews := config.get("mockupPreviews"), dict) and not cloudflare_preview_inputs(config):
        previews.pop("cloudflareCredentialsFile", None)
    rebase(config, stage)


def prepare_stargate_install(stage, source, cfg, bun_asset, required_late, checkout_rows, baseline, *, restore=None):
    """Build with the stage's own Bun (stage/bun, acquire_bun's), or pin the generation already built with those
    exact bytes."""
    staged_bun = stage / "bun"
    digest = stargate_source_tools.file_digest(staged_bun) if restore is None else None
    require(re.fullmatch(r"[0-9a-f]{64}", bun_asset), "Invalid Bun release checksum.")

    def record(selected):
        handoff = PreparedInstall(stage, selected, plan_result(cfg), required_late=required_late,
                                  repositories=cfg["repositories"], checkout_rows=tuple(checkout_rows),
                                  baseline=baseline, generation=None)
        handoff.record()
        return handoff

    # Selecting, pinning and recording a reused generation are one step for prune (pins_lock); a build is not held.
    with stargate_source_tools.pins_lock(APP) as locked:
        # Without app/src nothing was locked: a first publication could appear meanwhile, so build fresh.
        if restore is not None:
            import install_restore

            require(locked, "The named Stargate build is missing.")
            selected = install_restore.verify_build(APP, restore, bun_asset=bun_asset)
            stargate_source_tools.stage_bun(stage, (selected.path / stargate_source_tools.BUN).read_bytes())
            stargate_source_tools.verify_bun(staged_bun, selected.bun_digest)
        else:
            selected = stargate_source_tools.reusable(APP, source, digest, bun_asset) if locked else None
        if selected is not None:
            stargate_source_tools.pin(APP, selected.path, stage)
            return record(selected)
    return record(stargate_source_tools.build_candidate(staged_bun, source, stage / "bun-cache", digest, bun_asset))


# The values guided setup learns only once the local API runs, after prepare: nothing else crosses into the
# prepared run. Until then its inputs hold these stand-ins, from which prepare derives what publication requires.
LATE_VALUES = {"initiatives", "apiToken", "rearAdmiralApiToken", "enrolmentToken"}
PLANNED_TOKENS = {"apiToken": "planned.administrator.token", "rearAdmiralApiToken": "planned.rear-admiral.token"}
PLANNED_ENROLMENT_TOKEN = "senr1." + "A" * 64


def stood_in(config, private, extra):
    """The late values the prepared inputs still stand in for: each token still its stand-in, the enrolment token's
    stand-in, and, with any of them, the loopback API's initiatives."""
    late = {key for key, value in PLANNED_TOKENS.items() if private.get(key) == value}
    if (extra.get("tokens") or {}).get(ENROLMENT_TOKEN) == PLANNED_ENROLMENT_TOKEN:
        late.add("enrolmentToken")
    api = config.get("api") or {}
    if late and urlsplit(api.get("url", "")).hostname in LOOPBACK_HOSTS:
        late.add("initiatives")
    return tuple(sorted(late))


def apply_late(config, private, extra, late):
    """(config, private, extra) with the local API's late values, each checked: the one rule for the prepared run
    and for guided setup's own saved and registered inputs. Its arguments are left as they were."""
    require(isinstance(late, dict) and set(late) <= LATE_VALUES, "Invalid late installer values.")
    config, private, extra = (json.loads(json.dumps(value)) for value in (config, private, extra))
    api = config.get("api")
    require(not late or api and urlsplit(api["url"]).hostname in LOOPBACK_HOSTS,
            "Only a local API supplies values after preflight.")
    if "initiatives" in late:
        initiatives = late["initiatives"]
        require(isinstance(initiatives, list) and all(isinstance(value, str) and re.fullmatch(UUID, value)
                                                     for value in initiatives), "Invalid local API initiatives.")
        api["initiatives"] = initiatives
    for key in ("apiToken", "rearAdmiralApiToken"):
        if key in late:
            require(key in private, f"The prepared inputs have no {key} to replace.")
            private[key] = api_bearer(late[key], key)
    if late:
        validate_api_credentials(api, config.get("agentDispatch", {}), private)
    if "enrolmentToken" in late:
        require(api.get("enrolment"), "Only a signed local API issues late enrolment credentials.")
        extra["tokens"][ENROLMENT_TOKEN] = pattern(late["enrolmentToken"], ENROLMENT_TOKEN_TEXT,
                                                   "fleet enrolment token")
    return config, private, extra


def completed_inputs(handoff, late):
    """Require every late value prepare identified, and reject stand-ins even in fields just supplied."""
    require(isinstance(late, dict), "Invalid late installer values.")
    missing = sorted(set(handoff.required_late) - late.keys())
    require(not missing, f"The prepared install still needs late values: {', '.join(missing)}. Re-run setup.")
    placeholders = {*PLANNED_TOKENS.values(), PLANNED_ENROLMENT_TOKEN}
    require(not any(isinstance(value, str) and value in placeholders for value in late.values()),
            "A late installer value is one of setup's placeholder credentials. Re-run setup.")
    return apply_late(handoff.config(), handoff.secrets(), handoff.extra(), late)


def finalise_prepared(stage, late_path):
    """Add the local API's late values to the prepared inputs, all checked before any file changes;
    any other change needs a new prepare."""
    values = completed_inputs(PreparedInstall.parse(stage), read_json(late_path, private=True) if late_path else {})
    for name, value in zip(("fleet.json", "secrets.json", "extra-secrets.json"), values, strict=True):
        write_private(stage / name, json_text(value).encode())


def installed_inputs():
    """The mutable installed baseline used by prepare: the installed inputs, the fallback IRC bundles an officer
    without a replacement in the secrets directory signs in with (IRC_CERTS), and the engine-port reservations
    (ENGINE_PORTS). Include the installer-owned credential snapshots a unit may still load; explicit replacements
    prepared in this run's stage are not part of the installed baseline."""
    paths = [*(ETC / name for name in ("fleet.json", "secrets.json", "extra-secrets.json", "session-roots.json",
                                       "repository-sources.json")),
             STATE / "slug", STATE / ENGINE_PORTS, *SESSIONS.glob("*.json"), *IRC_CERTS.glob("*.pem"),
             *(ETC / "github-apps").glob("*/github-app.pem"), *(ETC / web.SECRETS).glob("*")]
    paths.extend(path for family in CREDENTIAL_FAMILIES for path in (ETC / family).glob("*")
                 if not path.name.startswith("."))  # install.sh's file glob does not publish dotfiles.
    return {str(path): stargate_source_tools.file_digest(path) for path in paths if path.is_file() and not path.is_symlink()}


def check_prepared(handoff, *, verify_source=False):
    """With the installer lock held, refuse stale work before beginning guided cutover or publishing anything."""
    require(list(handoff.checkout_rows) == checkout_registry(),
            "The fleet checkout registry changed after prepare. Re-run setup or the installer.")
    require(handoff.baseline == installed_inputs(),
            "Installed fleet inputs changed after prepare. Re-run setup or the installer.")
    require(handoff.source.bun_asset == stargate_source_tools.release_row("bun").checksum,
            "The installer's pinned Bun release changed after prepare. Re-run setup or the installer.")
    # The repository ID reservations again, before any live change, as preflight and render check them.
    check_repository_reservations(handoff.repositories)
    # The pins lock and directory too, so either stops the run before the cutover, not at publication.
    stargate_source_tools.check_publication_ready(APP)
    if verify_source:
        stargate_source_tools.verify_bun(handoff.directory / "bun", handoff.source.bun_digest)
        candidate = handoff.selected().path
        stargate_source_tools.verify_prepared(handoff.source, candidate,
                                              published=candidate != handoff.directory / "stargate")


def publish_prepared(directory, late=None):
    """Validate the late values, then select and record exactly the prepared generation and its own Bun."""
    handoff = PreparedInstall.parse(directory)
    check_prepared(handoff)
    source = handoff.selected()
    finalise_prepared(directory, late)
    stargate_source_tools.verify_bun(directory / "bun", source.bun_digest)
    STATE.mkdir(parents=True, exist_ok=True)
    with stargate_source_tools.pins_lock(APP):
        stargate_source_tools.check_pin_directory(APP)  # Again under the pins lock, before the selector moves.
        generation = stargate_source_tools.publish(APP, STATE / "pending", source,
                                                    reuse=source.path != directory / "stargate")
        stargate_source_tools.unpin(APP, source.path, directory)
    replace(handoff, generation=generation).record()
    config = rebase(handoff.config(), ETC)
    write_private(directory / "installed-fleet.json", json_text(config).encode())


class GatewayCheck(NamedTuple):
    """The account and runtime settings file render records for one gateway."""
    user: str
    settings: str

    @property
    def unit(self):
        return gateway_settings_unit(self.settings)

    @property
    def primary(self):
        return self.unit == PRIMARY_GATEWAY


def gateway_settings_unit(settings):
    """Derive the systemd unit from an installer's gateway settings stem."""
    path = Path(settings)
    unit = f"{PREFIX}{path.stem}.service"
    require(path.suffix == ".json" and GATEWAY_UNIT.fullmatch(unit), "Invalid gateway settings filename.")
    return unit


def gateway_record():
    """Strict installed gateway roster, or None if absent. Invalid and untrusted records never count as absence."""
    stale = "The installed gateway record is invalid or unreadable: run the installer again."
    text, why = read_trusted(ETC / "gateway-checks.json", {0, installer_io.ROOT_UID})
    require(why is None, stale)
    if text is None:
        return None
    try:
        rows = json.loads(text)
    except (ValueError, RecursionError):
        raise Invalid(stale) from None
    require(isinstance(rows, list) and all(isinstance(row, list) and len(row) == 2
            and all(isinstance(value, str) for value in row) for row in rows), stale)
    checks = [GatewayCheck(*row) for row in rows]
    for check in checks:
        path = Path(check.settings)
        require(re.fullmatch(r"[a-z][a-z0-9-]{0,31}", check.user) and str(ETC / path.name) == check.settings, stale)
    require(sum(check.primary for check in checks) == 1 and len({check.unit for check in checks}) == len(checks), stale)
    return checks


def unit_main_pid(unit, bun, deadline):
    """unit's main PID if, before deadline (time.monotonic), it is active with a main process running bun (the
    selected generation's), else None."""
    shown = subprocess.run(["systemctl", "show", "--property=ActiveState,MainPID", unit], capture_output=True,
                           text=True, check=True, timeout=max(deadline - time.monotonic(), 0.001))
    props = dict(line.split("=", 1) for line in shown.stdout.splitlines() if "=" in line)
    pid = int(props.get("MainPID", "0"))
    return pid if props.get("ActiveState") == "active" and pid > 0 and os.path.samefile(f"/proc/{pid}/exe", bun) \
        else None


def status_line(sock, deadline, target):
    """The status line of GET target's response on sock before deadline: None if the deadline passes first, and b""
    if the connection closes first. A response however slowly it arrives is bounded, and its body is not read."""
    sock.settimeout(max(deadline - time.monotonic(), 0.001))
    sock.sendall(b"GET " + target + b" HTTP/1.1\r\nHost: stargate\r\nConnection: close\r\n\r\n")
    line = b""
    while b"\r\n" not in line and len(line) < 256:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None
        sock.settimeout(remaining)
        chunk = sock.recv(256 - len(line))
        if not chunk:
            return b""
        line += chunk
    return line.split(b"\r\n", 1)[0]


def answers_fleet(sock, deadline):
    """Whether GET /api/fleet, the Engineer probe's endpoint, has a successful status line on sock before deadline."""
    line = status_line(sock, deadline, b"/api/fleet")
    return bool(line) and re.fullmatch(rb"HTTP/1\.[01] 2\d\d(?: .*)?", line) is not None


def gateway_socket_ready(unit, path, bun, deadline):
    """Before deadline: the primary gateway unit's listening dashboard socket belongs to its active generation, not
    a stale peer, and the gateway answers on it (answers_fleet). Each blocking call takes only the time left."""
    with socket.socket(socket.AF_UNIX) as sock:
        pid = unit_main_pid(unit, bun, deadline)
        if pid is None:
            return False
        return socket_peer(sock, path, deadline) == pid and answers_fleet(sock, deadline)


def socket_peer(sock, path, deadline):
    """The PID of the process listening on path, once sock connects to it before deadline (SO_PEERCRED). The kernel
    completes the connection from the listen backlog and names the listener even if it never accepts."""
    sock.settimeout(max(deadline - time.monotonic(), 0.001))
    sock.connect(str(path))
    peer, _, _ = struct.unpack("3i", sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
    return peer


def gateways_ready(generation, path, deadline):
    """Before deadline: every gateway unit render recorded (gateway-checks.json) runs the selected generation's Bun,
    and the primary also answers on its socket (gateway_socket_ready)."""
    bun = generation / stargate_source_tools.BUN
    try:
        checks = gateway_record()
        return bool(checks) and all(gateway_socket_ready(check.unit, path, bun, deadline) if check.primary
                   else unit_main_pid(check.unit, bun, deadline) for check in checks)
    except (OSError, ValueError, Invalid, subprocess.SubprocessError):
        return False


def wait_gateway_ready(generation, seconds=30):
    """Whether every rendered gateway is ready (gateways_ready) before one deadline: each attempt has one deadline
    of its own, the Engineer's probe timeout or what is left."""
    settings = read_json(ETC / "stargate.json")
    path = Path(settings["dataDirectory"]) / "dashboard.sock"
    deadline = time.monotonic() + seconds
    while (remaining := deadline - time.monotonic()) > 0:
        if gateways_ready(generation, path, time.monotonic() + min(PROBE_TIMEOUT, remaining)):
            return True
        time.sleep(max(min(0.25, deadline - time.monotonic()), 0))
    return False


def gateway_get(path, pid, target, deadline):
    """GET target on a new connection to the dashboard socket at path, before deadline: "unreached" (no socket,
    refused, or a listener other than pid), "stuck" (no complete status line in time), "error" (closed, reset or no
    status line), or the status code."""
    with socket.socket(socket.AF_UNIX) as sock:
        try:
            if socket_peer(sock, path, deadline) != pid:
                return "unreached"
        except OSError:
            return "unreached"
        try:
            line = status_line(sock, deadline, target)
        except TimeoutError:
            return "stuck"
        except OSError:
            return "error"
    match = None if line is None else re.fullmatch(rb"HTTP/1\.[01] (\d{3})(?: .*)?", line)
    return "stuck" if line is None else int(match[1]) if match else "error"


def gateway_reading(generation, path, deadline, final=False):
    """One reading of a restore's gateways: (each rendered gateway unit's main PID, the outcome of GET /api/fleet).
    "unreached" unless every unit runs the selected generation's Bun and the primary's socket listener is its main
    process; then "ok" for a 2xx before deadline, "stuck" for none in time or a 503 (Stargate's answer while eight
    requests wait on an engine), else "error". A stuck reading, or a final one that is ok, also needs a 2xx for
    GET /, Stargate's own page, which asks no engine, within its own PROBE_TIMEOUT; without it, "error". The units
    and the socket have their own PROBE_TIMEOUT too, so a reading near the end of the wait is never refused for
    lack of time."""
    bun = generation / stargate_source_tools.BUN
    own = time.monotonic() + PROBE_TIMEOUT
    try:
        checks, pids = gateway_record() or (), {}
        for check in checks:
            if (pid := unit_main_pid(check.unit, bun, own)) is None:
                return None, "unreached"
            pids[check.unit] = pid
        primary = next(check.unit for check in checks if check.primary)
    except (OSError, ValueError, Invalid, subprocess.SubprocessError, StopIteration):
        return None, "unreached"
    status = gateway_get(path, pids[primary], b"/api/fleet", deadline)
    outcome = (status if isinstance(status, str) else "ok" if 200 <= status < 300
               else "stuck" if status == 503 else "error")
    if outcome == "stuck" or final and outcome == "ok":
        page = gateway_get(path, pids[primary], b"/", time.monotonic() + PROBE_TIMEOUT)
        if not (isinstance(page, int) and 200 <= page < 300):
            outcome = "error"
    return pids, outcome


# How long a restore watches gateways that run without the fleet's state, at least: their main PIDs must not change.
GATEWAY_SETTLE = 10
STUCK_ENGINE_WARNING = ("subspace-fleet: warning: the gateway runs, but the fleet's state did not arrive; an officer's "
                        "engine may be stuck. Check the officers' engine journals, restart the stuck engine, then run "
                        "the installer again.")


def restore_gateway_ready(generation, seconds=30, settle=GATEWAY_SETTLE):
    """install.sh upgrade --restore's readiness (gateway_reading): a 2xx from /api/fleet during the wait passes, as
    it would in any run. Otherwise the gateways pass when a stuck engine alone explains the missing fleet state: a
    stuck reading counts, and an error, an unreached gateway or other PIDs throw away what was counted, so the wait
    starts again from the next stuck one. The final reading, at least settle seconds after the first counted one,
    asks again with its own PROBE_TIMEOUT: the same PIDs and a stuck answer pass with one fixed warning, a 2xx
    without it, anything else fails. At most seconds + settle + 3 * PROBE_TIMEOUT."""
    path = Path(read_json(ETC / "stargate.json")["dataDirectory"]) / "dashboard.sock"
    deadline, first = time.monotonic() + seconds, None
    while (remaining := deadline - time.monotonic()) > 0:
        pids, outcome = gateway_reading(generation, path, time.monotonic() + min(PROBE_TIMEOUT, remaining))
        if outcome == "ok":
            return True
        if outcome != "stuck" or first and first[1] != pids:
            first = None
        if outcome == "stuck" and first is None:
            first = time.monotonic(), pids
        time.sleep(max(min(0.25, deadline - time.monotonic()), 0))
    if first is None:
        return False
    time.sleep(max(first[0] + settle - time.monotonic(), 0))
    pids, outcome = gateway_reading(generation, path, time.monotonic() + PROBE_TIMEOUT, final=True)
    if pids != first[1] or outcome not in ("ok", "stuck"):
        return False
    if outcome == "stuck":
        print(STUCK_ENGINE_WARNING, file=sys.stderr)
    return True


def invocation_id(unit):
    """Return no evidence for a pending job. Even an unchanged ID can mask a queued start."""
    try:
        shown = subprocess.run(["systemctl", "show", "--property=InvocationID,Job", "--", unit],
                               capture_output=True, text=True, timeout=PROBE_TIMEOUT)
    except (OSError, subprocess.SubprocessError):
        return None
    fields = dict(line.split("=", 1) for line in shown.stdout.splitlines() if "=" in line)
    return fields.get("InvocationID") if shown.returncode == 0 and fields.get("Job") == "" else None



def first_gateway_install():
    """Prove this host has no installed or loaded gateways before accepting an absent roster."""
    # fleet.json is saved before render, even on a failed first install.
    if any(os.path.lexists(path) for path in (UNITS, RETIRED_UNITS, ETC / "gateway.json")):
        return False
    try:
        if any(GATEWAY_UNIT.fullmatch(path.name) for path in SYSTEMD.iterdir()):
            return False
        for command in ("list-units", "list-unit-files", "list-jobs"):
            # list-unit-files exits 1 on an unmatched pattern. List all services instead so a
            # failed systemd query is still distinguishable from a clean first installation.
            filters = ["--type=service"] if command == "list-unit-files" else ["--", "subspace-fleet-gateway*.service"]
            shown = subprocess.run(["systemctl", command, "--no-legend", "--plain", *filters],
                                   capture_output=True, text=True, timeout=PROBE_TIMEOUT)
            if shown.returncode:
                return False
            if command == "list-unit-files":
                if any(GATEWAY_UNIT.fullmatch(line.split()[0]) for line in shown.stdout.splitlines() if line.strip()):
                    return False
            elif shown.stdout.strip():
                return False
    except (OSError, subprocess.SubprocessError):
        return False
    return True


def gateway_job_clear(unit):
    """Confirm stop did not leave a start queued for an inactive gateway."""
    try:
        shown = subprocess.run(["systemctl", "show", "--property=Job", "--value", "--", unit],
                               capture_output=True, text=True, timeout=PROBE_TIMEOUT)
    except (OSError, subprocess.SubprocessError):
        return False
    return shown.returncode == 0 and not shown.stdout.strip()


def record_invocations(path):
    """Capture the installed gateways before writing any candidate settings."""
    checks = gateway_record()
    require(checks is not None or first_gateway_install(), "The installed gateway record is missing; refusing to render.")
    write_private(path, json_text({check.unit: invocation_id(check.unit) for check in checks or ()}).encode())


def stop_gateways(invocations, every=False):
    """Stop and confirm changed gateways, or all candidates after systemd accepted a start submission."""
    try:
        before = read_json(invocations, private=True)
        require(isinstance(before, dict) and all(GATEWAY_UNIT.fullmatch(unit) and (value is None or isinstance(value, str))
                                               for unit, value in before.items()), "Invalid gateway invocation record.")
        checks = gateway_record()
        require(checks is not None or (not every and not before and first_gateway_install()),
                "The candidate gateway record is missing.")
    except (Invalid, OSError) as error:
        stop_units([PRIMARY_GATEWAY])  # Best effort; it is still impossible to confirm cleanup of the whole set.
        raise Invalid(f"{error} The candidate gateways are unknown, so the installer's cleanup could not be "
                      "completed: stop the fleet's gateway units with systemctl, then run the installer again.") from None
    units = list(dict.fromkeys([*before, *(check.unit for check in checks or ())]))
    if not every:
        def changed(unit):
            recorded, now = before.get(unit, ""), invocation_id(unit)
            return recorded is None or now is None or now != recorded

        units = [unit for unit in units if changed(unit)]
    # A pending start may have no InvocationID yet. A synchronous stop cancels that job.
    require(not units or (stop_units(units) and all(gateway_job_clear(unit) for unit in units)), "The candidate gateways could not all be confirmed stopped: the "
            "installer's cleanup could not be completed. Stop them with systemctl, then run the installer again.")
    print(f"subspace-fleet: stopped and confirmed {', '.join(units)}." if units else
          "subspace-fleet: no gateway ran the new settings, so the live gateways were left running.")


def activate_prepared(directory, restore=False):
    """The commit point: the selected generation is the one applied, and every rendered gateway runs it, the
    primary answering (in a restore, restore_gateway_ready). Nothing is pruned yet (prune_prepared): a failed
    activation leaves the previous one intact."""
    handoff = PreparedInstall.parse(directory)
    require(handoff.generation is not None and applied_stargate() == handoff.generation,
            "The activated gateway does not match the prepared generation.")
    require(stargate_source_tools.selected_checkout(APP, handoff.source.repo, handoff.source.ref) == handoff.generation,
            "The activated gateway does not match the selected Stargate generation.")
    ready = restore_gateway_ready(handoff.generation) if restore else wait_gateway_ready(handoff.generation)
    require(ready, "The new Stargate gateway did not become ready. "
            "Previous Stargate generations were kept; check the gateway and run the installer again.")


def prune_prepared(directory):
    """After activation, a post-activation step: remove the selected generation's unpinned peers."""
    handoff = PreparedInstall.parse(directory)
    stargate_source_tools.prune(APP, handoff.source.repo, handoff.source.ref)


def stage_and_check(cfg, checkout, *, stage, restore=None, selection=None):
    repo, ref = (cfg["stargate"][key] for key in ("repo", "ref"))
    target = stage / "stargate"
    stargate_source_tools.require_git()
    if restore is not None:
        import install_restore

        path = install_restore.build_path(APP, restore)
        source = stargate_source_tools.StagedStargate(repo, ref, path)
    elif checkout is None:
        source = stargate_source_tools.stage_pin(APP, selection or stargate_source_tools.StargatePin(repo, ref), target,
                                                 stargate_fetch_hint(repo), installed_stargate())
    else:
        source = stargate_source_tools.import_checkout(repo, ref, checkout, target)
    features = stargate_features(source.path)
    require_stargate_capabilities(cfg, features)
    return source, features


def check_fleet_slug(cfg):
    slug_path = STATE / "slug"
    if slug_path.exists() and os.access(slug_path, os.R_OK):
        require(slug_path.read_text().strip() == cfg["slug"], "Fleet slug is immutable on this VM.")


def checked_fleet_inputs(cfg, saved, installed):
    check_fleet_slug(cfg)
    if os.access(SESSIONS, os.R_OK | os.X_OK):
        captain_pins(cfg)
        rear_pin(cfg)
    # A plan without access to the installed inputs leaves the new-crew check to the real run.
    if saved is not None or not installed.exists():
        check_new_crew_named(cfg, saved or {})


def add_input_arguments(parser):
    parser.add_argument("config", type=Path)
    parser.add_argument("secrets", type=Path)
    parser.add_argument("prune", choices=("true", "false"))
    parser.add_argument("--secrets-dir", type=Path)
    parser.add_argument("--payload-manifest", type=Path)
    parser.set_defaults(bootstrap_preview=None)
    parser.add_argument("--stage", type=Path, required=True)
    parser.add_argument("--stargate-checkout", type=Path)
    parser.add_argument("--audit-identity", choices=AUDIT_IDENTITIES, default="supplied")
    parser.add_argument("--defer-demo-overlay-user", action="store_true")


class CheckedInstall(NamedTuple):
    config: dict
    private: dict
    cfg: dict
    saved: dict | None
    source: stargate_source_tools.StagedStargate
    features: StargateFeatures
    inputs: InstallInputs | None  # Only an isolated fixture plan defers host inputs.
    checkout_rows: list
    baseline: dict | None


def prepare_baseline(recorded=None):
    """prepare's baseline of the installed inputs (installed_inputs), captured before it reads any of them. recorded
    is guided setup's own capture, taken before it read the installed state its inputs derive from: the two must
    agree, so that a change between setup's reads and prepare's is refused, not adopted."""
    baseline = installed_inputs()
    if recorded is not None:
        require(read_json(recorded, private=True) == baseline,
                "Installed fleet inputs changed while setup was reading them. Re-run setup.")
    return baseline


def checked_install(options, *, preparing=False, restore=None):
    require(not options.offline or options.plan_result is None,
            "An offline plan cannot write --plan-result.")
    require(not options.offline or options.stargate_checkout,
            "An offline plan needs --stargate-checkout: it cannot fetch Stargate.")
    host = PairPreflight(options) if not preparing and options.fixture_host else HostPreflight()
    baseline = prepare_baseline(options.installed_baseline) if preparing else None
    config = read_json(options.config)
    staged_json_text("fleet.json", config)
    private = read_json(options.secrets, private=True)
    verb = "prepare" if preparing else "plan"
    if options.installed is not None:
        # The Engineer's pair plan: the upgrade from the synthetic installed fleet it supplies, as its comparison is.
        installed = options.installed
        prior = installed_fleet_config(installed)
        require(prior is not None, "The installed fleet.json given with --installed does not exist.")
    else:
        installed = ETC / "fleet.json"
        prior = read_or_defer(verb, installed_fleet_config, installed)
    saved = None if prior is DEFERRED else prior
    checkout_rows = checkout_registry(allow_unreadable=not preparing)
    host.snapshot(options.stage, config)
    cfg = validate(config, private, check_files=host.check_files, installed={} if prior is DEFERRED else prior,
                   checkout_rows=checkout_rows)
    # A guided run already resolved and staged its checkout. Repair and restore replay their recorded commit.
    selection = None
    gateway = config.get("stargate", {})
    if "ref" not in gateway:
        repo = cfg["stargate"]["repo"]
        if not is_public_stargate(repo):
            # A repo-only fork used the built-in commit of its original installer, which can differ from ours.
            if restore is not None:
                ref = restore["commit"]  # The repository is checked below.
            else:
                running = installed_stargate()
                require(running is not None and running.repo == repo,
                        f"Stargate repository {repo} requires stargate.ref.")
                ref = running.ref
            gateway["ref"] = cfg["stargate"]["ref"] = ref
        elif not (options.stargate_checkout or restore or getattr(options, "reapply", False)):
            release, ref = stargate_source_tools.latest_release(repo, OUTBOUND_HELP)
            selection = stargate_source_tools.StargateSelection(repo, ref, release)
            cfg["stargate"]["ref"] = ref
            config.setdefault("stargate", {})["resolvedRef"] = ref
            print(f"Selected Stargate {release} at {ref}.")
    if restore is not None:
        require((cfg["stargate"]["repo"], cfg["stargate"]["ref"]) == (restore["repository"], restore["commit"]),
                "The restore file does not match the configured Stargate source.")
    policy = engineer_preflight(cfg, verb, options.bootstrap_preview or installer_io.BOOTSTRAP_CHECKOUT,
                                options.payload_manifest)
    accounts = people.Accounts()
    users = cfg["engineer"]["requestUsers"] if cfg["engineer"] else None

    def admit(hosts):
        with engineer_admission.pinned(engineer_grant.PATH, lock=preparing and not options.read_only,
                                       accounts=accounts) as admission:
            admission.check(users, hosts.identities, reapply=getattr(options, "reapply", False))

    host_config = cfg
    if options.defer_demo_overlay_user:
        host_config = {**cfg, "sites": [{key: value for key, value in site.items()
                                         if key != "overlayUser" or value != DEMO_OVERLAY_USER}
                                        for site in cfg["sites"]]}
    resolve_hosts(host_config, accounts=accounts, strict=preparing, admit=admit)
    host.listeners(cfg["sites"])
    checked_fleet_inputs(cfg, saved, installed)
    check_repository_reservations(cfg["repositories"])
    source, features = stage_and_check(cfg, options.stargate_checkout, stage=options.stage, selection=selection,
                                       **({"restore": restore} if restore is not None else {}))
    inputs = collect_install_inputs(cfg, options, saved, host, preparing=preparing)
    engineer_notes(cfg, verb, policy)
    return CheckedInstall(config, private, cfg, saved, source, features, inputs, checkout_rows, baseline)


def install_plan(options):
    checked = checked_install(options)
    bundles = checked.inputs.bundles if checked.inputs is not None else None
    print_plan(checked.cfg, checked.saved, bundles, checked.features, not options.no_systemd)
    if options.plan_result:
        options.plan_result.write_text(json_text(plan_result(checked.cfg).wire()))


def install_prepare(options):
    require(not (options.read_only and options.reapply), "--reapply is only for a real upgrade.")
    require(not options.restore or options.reapply and not options.read_only,
            "--restore is only for a real upgrade, which keeps the Engineer requesters as a reapply does.")
    restore = {}
    if options.restore:
        import install_restore

        try:
            manifest = stargate_source_tools.file_digest(options.payload_manifest)
            restore = {"restore": install_restore.check(options.restore, manifest)["stargate"]}
        except install_restore.Refused as error:
            raise Invalid(str(error)) from None
    boundary = (nullcontext() if options.read_only else
                engineer_admission.close_on_failure(engineer_grant.PATH, people.IdentityError))
    with boundary:
        checked = checked_install(options, preparing=True, **restore)
    require(checked.inputs is not None, "Prepare needs verified host inputs.")
    if not restore and (rule := peer_merge_rule(checked.cfg, checked.features)):
        # A real install, upgrade or guided setup prepares without showing a plan, so the operator learns the selected
        # Stargate's merge rule here; a restore adds nothing new.
        print(rule)
    write_prepare_stage(options.stage, checked.cfg, checked.config, checked.private, checked.inputs)
    if checked.cfg["engineer"]:
        (options.stage / "engineer-enabled").touch()
    if options.irc_checkout:
        stage_irc_checkout(options.irc_checkout, checked.cfg, options.stage)
    bun = stargate_source_tools.release_row("bun")
    bun_asset = bun.checksum if restore else stargate_source_tools.acquire_bun(bun, STATE / "release-cache", options.stage)
    prepare_stargate_install(options.stage, checked.source, checked.cfg, bun_asset,
                             stood_in(checked.config, checked.private, checked.inputs.extra), checked.checkout_rows,
                             checked.baseline, **restore)


def stage_irc_checkout(checkout, cfg, stage):
    """Copy guided setup's local IRC checkout into the private stage, at the revision fleet.json pins: apply
    publishes it under the installer lock, and nothing reaches the live sources before then."""
    irc = cfg["irc"]
    require(irc["mode"] == "local", "Only local IRC takes a prepared IRC checkout.")
    try:
        head = subprocess.run(["git", "-C", checkout, "rev-parse", "HEAD"], capture_output=True, text=True,
                              check=True, timeout=30).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        raise Invalid("The prepared IRC checkout is not a Git checkout.") from None
    require(head == irc["compose"]["ref"] and (Path(checkout) / "subspace-irc/compose.yaml").is_file(),
            "The prepared IRC checkout does not match fleet.json's IRC revision.")
    shutil.copytree(checkout, stage / "irc", symlinks=True)


def prepared_configuration(stage):
    """Load the checked inputs and generation for render and each commissioning pass."""
    prepared = PreparedInstall.parse(stage)
    require(prepared.generation is not None, "The prepared install has not been published.")
    configuration = prepared.config()
    cfg = validate(rebase(configuration, stage, unit_root=ETC), prepared.secrets(),
                   checkout_rows=list(prepared.checkout_rows), installed=configuration)
    return prepared, cfg


def render_install(options):
    """Render the prepared run's own inputs for the generation publish-stargate selected and recorded."""
    stage = options.prepared_stage
    prepared, cfg = prepared_configuration(stage)
    for root in captain_roots(cfg).values():
        if root["notice"]:
            print(root["notice"])
    # The stage's own IRC bundles and site files: the installed copies are for later runs.
    render(cfg, prepared.extra(), stargate_features(prepared.generation), options.prune == "true",
           bundles=prepared.irc_bundles(cfg), sites=stage / web.SECRETS, stage=stage,
           restore=getattr(options, "restore", False))


def print_effective_config(options):
    # This inspection is offline and does not render or apply any configuration. Imported here, not at startup, so no
    # service command depends on a module an interrupted upgrade may not have published yet.
    import engineer_effective

    try:
        # Silence what reading and validating print: it may quote an input.
        with (open(os.devnull, "w", encoding="utf-8") as devnull, contextlib.redirect_stdout(devnull),
              contextlib.redirect_stderr(devnull)):
            credentials = read_json(options.secrets, private=True)
            # An upgrade's settings follow the installed snapshot it is given, as the upgrade itself would.
            installed = (mapping(read_json(options.installed, private=True), "installed fleet.json")
                         if options.installed else None)
            # Only the supplied files: not the host's checkout registry or its engines' allocated ports.
            cfg = validate(read_json(options.config, private=True), credentials, check_files=False,
                           installed=installed, checkout_rows=[], engine_rows={})
            # The helper's one entry point: a helper older than it has none, and the verb refuses below.
            result = engineer_effective.effective_report(cfg, credentials, EFFECTIVE_PRIVATE_PATHS,
                                                         EFFECTIVE_INPUT_PATHS)
    except Exception:
        # An error from a validator may quote a rejected input. Never publish it.
        raise Invalid("Could not validate effective configuration.") from None
    print(result)


# What the Engineer may pass this runtime beyond what every pinned runtime takes, as "verb --option". A pinned
# runtime is read, never run, to see this (engineer_pair.interface): one literal, kept to what installer_actions
# registers.
ENGINEER_INTERFACE = ("effective-config --installed", "plan --offline", "plan --installed", "plan --fixture-host")


def installer_actions():
    """The install-time actions, each with its own arguments."""
    # The verbs still in main's own chain move into this table over time.
    actions = {}

    def action(verb, handler):
        result = actions[verb] = argparse.ArgumentParser(prog=f"subspace-fleet {verb}", allow_abbrev=False)
        result.set_defaults(handler=handler)
        return result

    effective = action("effective-config", print_effective_config)
    effective.add_argument("--config", type=Path, required=True)
    effective.add_argument("--secrets", type=Path, required=True)
    effective.add_argument("--installed", type=Path, help="the installed configuration an upgrade starts from")
    render = action("render", render_install)
    render.add_argument("--prepared-stage", type=Path, required=True)
    # install.sh upgrade --restore: no repository refresh (render_fleet).
    render.add_argument("--restore", action="store_true")
    render.add_argument("prune", choices=("true", "false"))
    checked = action("check-prepared", lambda options: check_prepared(PreparedInstall.parse(options.directory)))
    checked.add_argument("directory", type=Path)
    publish = action("publish-stargate", lambda options: publish_prepared(options.directory, options.late))
    publish.add_argument("directory", type=Path)
    publish.add_argument("--late", type=Path)
    activate = action("activate-stargate", lambda options: activate_prepared(options.directory, options.restore))
    # install.sh upgrade --restore: gateways that run without the fleet's state pass (restore_gateway_ready).
    activate.add_argument("--restore", action="store_true")
    activate.add_argument("directory", type=Path)
    prune = action("prune-stargate", lambda options: prune_prepared(options.directory))
    prune.add_argument("directory", type=Path)
    record = action("record-invocations", lambda options: record_invocations(options.invocations))
    record.add_argument("invocations", type=Path)
    stop = action("stop-gateways", lambda options: stop_gateways(options.invocations, options.every))
    stop.add_argument("invocations", type=Path)
    # Once the start has been submitted, every recorded gateway counts, whatever its invocation.
    stop.add_argument("--all", dest="every", action="store_true")
    plan = action("plan", install_plan)
    add_input_arguments(plan)
    plan.add_argument("--bootstrap-preview", type=Path)
    plan.add_argument("--plan-result", type=Path)
    plan.add_argument("--no-systemd", action="store_true")
    # The Engineer's pair plan has no network: it reaches nothing, names what it leaves to the real run, and so
    # needs its Stargate source supplied (--stargate-checkout).
    plan.add_argument("--offline", action="store_true")
    plan.add_argument("--fixture-host", action="store_true")
    # It plans the upgrade from the installed fleet.json it is given, never the host's.
    plan.add_argument("--installed", type=Path)
    prepare = action("prepare", install_prepare)
    prepare.set_defaults(offline=False, installed=None)  # a real run is never offline, and reads the host's own fleet
    add_input_arguments(prepare)
    # Guided setup's local IRC checkout of its payload (irc_source), kept in the stage until apply publishes it.
    prepare.add_argument("--reapply", action="store_true")
    # install.sh upgrade --restore, which also passes --reapply: no repository's URL is read (collect_install_inputs).
    prepare.add_argument("--restore", type=Path)
    prepare.add_argument("--read-only", action="store_true")
    prepare.add_argument("--irc-checkout", type=Path)
    # Guided setup's capture of the installed inputs before it read them (prepare_baseline).
    prepare.add_argument("--installed-baseline", type=Path)
    return actions
DEFERRED = object()


def read_or_defer(verb, read, *args):
    """Leave what a non-root plan cannot read to the real run, saying so; for any other verb, it stops the run."""
    try:
        return read(*args)
    except installer_io.Deferred as deferred:
        if verb != "plan":
            raise
        print(deferred)
        return DEFERRED


def engineer_preflight(cfg, verb, bootstrap, manifest):
    if not cfg["engineer"] or verb not in {"plan", "prepare"}:
        return
    try:
        read_or_defer(verb, engineer_install.check_account, STATE)
    except Invalid as error:
        raise people.IdentityError(str(error)) from error
    policy = read_or_defer(verb, engineer_install.preflight)
    # Only an installed sudo's policy can be proved; without sudo, the real run installs it and checks it then.
    if verb == "plan":
        if policy is engineer_install.Policy.UNPROVABLE:
            print(f"The real run proves that sudo's policy includes {engineer_install.SUDOERS_D}, which a "
                  "read-only plan cannot.")
        elif policy is engineer_install.Policy.SUDO_MISSING:
            print("The real run installs sudo and checks its policy before granting the Chief Engineer access.")
    if verb != "plan" or read_or_defer(verb, bootstrap_readable, bootstrap) is not DEFERRED:
        read_or_defer(verb, require_bootstrap, bootstrap, manifest)
    return policy


def engineer_notes(cfg, verb, policy):
    if verb == "plan":
        state = f"on — {engineer_install.USER} gets passwordless sudo (root-equivalent)" if cfg["engineer"] else "off"
        print(f"Chief Engineer: {state}.")
    if policy is engineer_install.Policy.SUDO_MISSING:
        print("Installing sudo also activates the distribution's stock %sudo/%admin rules for existing members.")


def checked_config(directory):
    """The installed-format fleet.json and secrets.json in directory, validated without checking the files they
    name, as the commands that run on an installed fleet read them."""
    return validate(read_json(directory / "fleet.json", private=True),
                    read_json(directory / "secrets.json", private=True), check_files=False)


def usage_guard_summary(tail):
    configured = checked_config(ETC)
    print(usage_guard_line(configured["usageGuard"], configured["members"][0]))


def stage_arg(tail, option="--stage"):
    if tail[:1] == [option]:
        require(len(tail) >= 2, f"{option} takes the private installer staging directory.")
        return Path(tail[1]), tail[2:]
    return None, tail


def render_command(tail):
    """Converge the installed fleet using only the private installer snapshot."""
    stage, tail = stage_arg(tail)
    require(stage is not None and len(tail) == 1, "render takes --stage DIR PRUNE")
    prune, = tail
    require(prune in ("true", "false"), "render's PRUNE must be true or false.")
    config = read_staged_json(stage / "fleet.json", owner=engineer_grant.OWNER)
    cfg = validate(config, read_json(stage / "secrets.json", private=True), installed=config)
    check_inputs(cfg, config, installed_only=True)
    # Say once per install which captains keep a root other than the workspace, and why.
    for root in captain_roots(cfg).values():
        if root["notice"]:
            print(root["notice"])
    render(cfg, read_protected_cache(stage / "extra-secrets.json", missing_ok=False), prune=prune == "true", stage=stage)


def check_inputs(cfg, saved_config, *, installed_only):
    """Check the validated fleet's installed state and Stargate source."""
    installed = ETC / "fleet.json"
    slug_path = STATE / "slug"
    if slug_path.exists() and os.access(slug_path, os.R_OK):
        require(slug_path.read_text().strip() == cfg["slug"], "Fleet slug is immutable on this VM.")
    if os.access(SESSIONS, os.R_OK | os.X_OK):
        # Refuse a changed crew roster or first repository before anything is installed.
        captain_pins(cfg)
        rear_pin(cfg)
    # A new captain's crew are named; the installed fleet says which captains are new. A dry run that cannot read it
    # leaves the check to the real run.
    if saved_config is not None or not installed.exists():
        check_new_crew_named(cfg, saved_config or {})


def prepare_flags(verb, tail):
    """Return managed, reapply and the positional inputs without modifying the arguments."""
    flags, positional = set(), []
    for arg in tail:
        if arg not in {"--no-systemd", "--reapply"}:
            positional.append(arg)
            continue
        require(arg not in flags, f"Duplicate {arg} option.")
        flags.add(arg)
    require("--reapply" not in flags or verb == "prepare", "--reapply is only for a real upgrade.")
    require("--no-systemd" not in flags or verb == "plan", "--no-systemd is only a plan option here.")
    return "--no-systemd" not in flags, "--reapply" in flags, positional


def main(args):
    verb, *tail = args
    if verb == "render" and tail and tail[0].partition("=")[0] == "--root":
        # A preview in its own process (render_root.py): it rebinds the installer's path globals and refuses every
        # host change, so nothing it does can reach this process or this host.
        # SIGINT, SIGTERM, SIGHUP and SIGQUIT go to the child, which removes its stage, then exits: wait for it. One
        # that arrives before the child starts is sent once it has.
        children, received = [], []
        for signum in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT):
            signal.signal(signum, lambda number, _frame: [received.append(number),
                                                          *(child.send_signal(number) for child in children)])
        children.append(subprocess.Popen([sys.executable, "-B", str(Path(__file__).with_name("render_root.py")),
                                          *tail]))
        for number in received:
            children[0].send_signal(number)
        code = children[0].wait()
        sys.exit(code if code >= 0 else 128 - code)
    boundary = (engineer_admission.close_on_failure(engineer_grant.PATH, people.IdentityError)
                if verb in {"render", "commission"} else nullcontext())
    with boundary:
        if verb == "render" and tail[:1] == ["--stage"]:
            return render_command(tail)
        run_command(verb, tail)


def run_command(verb, tail):
    stage = prepared_stage = None
    restore = False
    if verb == "commission":
        if tail[:1] == ["--prepared-stage"]:
            prepared_stage, tail = stage_arg(tail, "--prepared-stage")
            # install.sh upgrade --restore's (commission's docstring): only with the prepared stage.
            if tail[:1] == ["--restore"]:
                restore, tail = True, tail[1:]
        else:
            stage, tail = stage_arg(tail)
    actions = installer_actions()
    if verb in actions:
        options = actions[verb].parse_args(tail)
        options.handler(options)
    elif verb == "launch-record":
        require(len(tail) == 2, "Name the gateway unit and its checkout.")
        record_launch(*tail)
    elif verb == "usage-guard-summary":
        config = read_json(ETC / "fleet.json", private=True)
        configured = validate(config, read_json(ETC / "secrets.json", private=True), check_files=False)
        print(usage_guard_line(configured["usageGuard"], configured["members"][0]))
    elif verb == "credential-families":
        print("\n".join(CREDENTIAL_FAMILIES))
    elif verb == "commission":
        existing = tail[1:] == ["existing"]
        commission(tail[0] == "true", existing=existing,
                   restart_marker=Path(tail[1]) if len(tail) == 2 and not existing else None,
                   stage=stage, prepared_stage=prepared_stage, **({"restore": True} if restore else {}))
    elif verb == "engine":
        engine(tail[0], attach="attach" in tail[1:])
    elif verb == "launch-record":
        require(len(tail) == 2, "Name a gateway unit and its checkout.")
        record_launch(*tail)
    elif verb == "gateway":
        gateway(tail[0], tail[1:])
    elif verb == "maintenance":
        maintain(tail[0])
    elif verb == "prepare-builds":
        cfg = checked_config(ETC)
        require(not build_health(cfg, "prepare"), "Some accounts need build preparation.")
    elif verb == "verify-toolchains":
        verify_toolchains()
    elif verb == "check-screenshots":
        check_screenshots()
    elif verb == "swap":
        # Make sure the VM has swap (lib/memory.py). Never fails the install: a problem is reported.
        cfg = checked_config(ETC)
        for line in memory.apply_swap(cfg["memory"]["swap"], memory.swap_state(), memory.total_memory()):
            print(line)
    elif verb == "preview-publisher":
        # The publisher's unit, for install.sh to start it again if activation fails after share-previews.
        print(f"{PREFIX}{PREVIEW_PUBLISHER}.service")
    elif verb == "collector-units":
        print(*USAGE_COLLECTOR_UNITS, sep="\n")
    elif verb == "check-usage-collection":
        usage_check.limit_to(usage_check.LIMIT)
        check_usage_collection()
    elif verb == "activate-proxy":
        activate_proxy()
    elif verb == "share-previews":
        # In install.sh's activation, just before the units start: previews published before the web server served
        # them become its group's (lib/web.py share_previews).
        unit = f"{PREFIX}{PREVIEW_PUBLISHER}.service"
        config = read_json(ETC / "fleet.json", private=True)
        if (SYSTEMD / unit).is_file() and not mockups.cloudflare(config.get("mockupPreviews", {})):
            web.share_previews(ETC, STATE / mockups.STORE, lambda: stop_units([unit]),
                               lambda: subprocess.run(["systemctl", "start", unit], check=False))
    elif verb == "memory-summary":
        # The install summary: each engine's limits and why, limits set by hand, and the VM's swap.
        require(not tail or tail in (["--no-systemd"], ["no-systemd"]), "memory-summary takes only --no-systemd.")
        cfg = checked_config(ETC)
        for line in memory_lines(cfg, installed=True, managed=not tail):
            print(line)
    elif verb == "share-database":
        share_database(tail[0])
    elif verb == "view-config":
        view_config(*tail)
    elif verb == "history-read":
        history_read(tail[0])
    elif verb == "mirror-claude":
        agentsview.mirror_claude(*map(Path, tail))
    elif verb == "check":
        checks = gateway_record()
        require(checks is not None, "The installed gateway record is missing.")
        for check in checks:
            run(APP / "lib/runtime.py", "gateway", check.settings, "config", "check", user=check.user)
    elif verb == "cloud":
        provision_cloud(json.load(sys.stdin), tail == ["true"])
    elif verb == "role":
        provision_role(json.load(sys.stdin))
    elif verb == "workspace-instructions":
        # Run as the captain: its workspace AGENTS.md and CLAUDE.md, keeping the operator notes.
        provision_workspace(json.load(sys.stdin))
    elif verb == "repo-refresh-policy":
        require(len(tail) == 3, "Name an operation, configured repository, and peer UID.")
        print(json.dumps(repository_refresh_policy(*tail)))
    elif verb == "agent-header":
        # Stargate's Claude backend runs this as the officer for its Subspace MCP server's headers.
        require(len(tail) == 1 and re.fullmatch(r"[a-z][a-z0-9-]{0,23}", tail[0]), "Name one agent account.")
        print(json.dumps({AGENT_HEADER: tail[0]}))
    elif verb == "prune-app-keys":
        cfg = validate(read_json(ETC / "fleet.json"), read_json(ETC / "secrets.json", private=True))
        for person in cfg["members"]:
            if "githubApp" not in person:
                (ETC / "github-apps" / person["id"] / "github-app.pem").unlink(missing_ok=True)
    elif verb == "gateway-key":
        gateway_key()
    elif verb == "irc":
        compose(tail)
    elif verb == "irc-fingerprints":
        # The install summary: each officer's certificate fingerprint for the IRC operator to bind.
        cfg = validate(read_json(ETC / "fleet.json", private=True), read_json(ETC / "secrets.json", private=True))
        if cfg["irc"]["auth"] == "certificate":
            print("\n".join(irc_sign_in(cfg)))
    else:
        raise Invalid("Unknown runtime action.")


def cli(argv):
    """main as the installer runs it: an error is one line on stderr and a failed exit, never a traceback."""
    try:
        main(argv)
    except (Invalid, sessions.SessionError) as exc:
        sys.exit(f"subspace-fleet: {exc}")
    except (OSError, ValueError, subprocess.CalledProcessError):
        sys.exit("subspace-fleet: runtime command or configuration failed.")


if __name__ == "__main__":
    cli(sys.argv[1:])
