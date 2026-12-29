"""Fleet section rules shared by the installer, guided setup and the Engineer's source inventory.

This module describes IRC and Stargate settings, source selection, and the installer's gateway launch and its
record. It uses the standard library, fleet_validate, standard_channels, fleet_records and, to measure a launch, the
Engineer's Git reader and trust rules; it never imports runtime.py. Tests patch STARGATE_REPO, SUBSPACE_REPO and
HTTPS_GIT_URL for local Git fixtures, and LAUNCH_RECORDS for a fixture launch directory."""

from collections import namedtuple
import json
import os
from pathlib import Path
import re
import stat
from urllib.parse import urlsplit

from engineer_git import object_id, read_repository, run as git_run, verified_tree
from engineer_model import INSTALLED_UNITS as ENGINEER_UNITS
import engineer_trust
import fleet_records
from fleet_validate import (COMMIT_SHA, ETC, HTTPS_GIT_URL, LOOPBACK, LOOPBACK_HOSTS, MEMBER_ID, UUID, Invalid,
                            absolute_file, boolean, channel, checked_name, fields, fleet_slug, host, ip,
                            irc_account_name, plain_absolute, port, require, url)
import standard_channels

# How runtime.py launches the Stargate gateway, which the Engineer's inventory recognises: the installer's Bun
# (GATEWAY_BUN, under its APP directory) on this file of the checkout.
GATEWAY_BUN = "bin/bun"
STARGATE_MAIN = "src/main.ts"
SUBSPACE_REPO = "https://github.com/aiconsultancy/subspace.git"
IRC_PAYLOAD_AUTHOR = "Subspace setup"
IRC_PAYLOAD_EMAIL = "setup@example.com"
IRC_PAYLOAD_DATE = "946684800 +0000"  # 2000-01-01T00:00:00Z in Git's internal format.
IRC_PAYLOAD_MESSAGE = "subspace-irc from setup payload"
# The projection contract setup's payload-derived IRC commit and the survey's verifier share. Its root holds
# IRC_PAYLOAD_REQUIRED; every entry is a regular file or a directory (no symlinks, submodules or special files); a
# name in IRC_PAYLOAD_IGNORED is left out at any depth and one in IRC_PAYLOAD_UNSUPPORTED refuses the projection.
# Ignore and attribute files are never consulted: a .gitignore is an ordinary file, staged with everything else.
# The verifier also requires Git's canonical tree order.
IRC_PAYLOAD_REQUIRED = "compose.yaml"
IRC_PAYLOAD_IGNORED = {".env", "__pycache__", ".local"}
IRC_PAYLOAD_UNSUPPORTED = {".git", ".gitattributes", ".gitmodules"}


def irc_payload_commit(tree):
    """The object ID of setup's parentless commit containing only the committed subspace-irc tree."""
    if not tree or not COMMIT_SHA.fullmatch(tree):
        return None

    root = object_id("tree", b"40000 subspace-irc\0" + bytes.fromhex(tree))
    identity = f"{IRC_PAYLOAD_AUTHOR} <{IRC_PAYLOAD_EMAIL}> {IRC_PAYLOAD_DATE}"
    return object_id("commit", f"tree {root}\nauthor {identity}\ncommitter {identity}\n\n{IRC_PAYLOAD_MESSAGE}\n"
                     .encode("ascii"))


def irc_payload_problem(directory):
    """Why setup cannot project the payload's subspace-irc directory under the contract, or None (the producer's
    side of canonical_irc_tree)."""
    try:
        root = os.lstat(Path(directory) / IRC_PAYLOAD_REQUIRED)
        if not stat.S_ISREG(root.st_mode):
            return f"it has no regular {IRC_PAYLOAD_REQUIRED}"
        pending = [Path(directory)]
        while pending:
            with os.scandir(pending.pop()) as entries:
                for entry in entries:
                    if entry.name in IRC_PAYLOAD_UNSUPPORTED:
                        return f"it holds {entry.name}"
                    if entry.name in IRC_PAYLOAD_IGNORED:
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        pending.append(Path(entry.path))
                    elif not entry.is_file(follow_symlinks=False):
                        return f"{entry.name} is not a regular file or directory"
    except OSError as error:
        return f"it cannot be read: {error.strerror or type(error).__name__}"
    return None


def canonical_irc_tree(run_git, root):
    """Whether the hashed subspace-irc tree meets the projection contract (irc_payload_problem's), in Git's
    canonical order, so it is exactly what setup's projection of the same files commits."""
    excluded = {name.encode("ascii") for name in IRC_PAYLOAD_IGNORED | IRC_PAYLOAD_UNSUPPORTED}
    pending, seen, remaining = {root}, set(), 8192
    while pending:
        tree = pending.pop()
        entries = verified_tree(run_git, tree)
        if entries is None or not entries or len(entries) > remaining or len(seen) >= 256:
            return False
        required = entries.get(IRC_PAYLOAD_REQUIRED.encode("ascii"), (None,))[0]
        if tree == root and required not in {b"100644", b"100755"}:
            return False
        names = list(entries)
        if names != sorted(names, key=lambda name: name + b"/" if entries[name][0] == b"40000" else name):
            return False
        remaining -= len(entries)
        seen.add(tree)
        for name, (mode, oid) in entries.items():
            if name in excluded:
                return False
            if mode == b"40000":
                if oid not in seen:
                    pending.add(oid)
            elif mode not in {b"100644", b"100755"}:
                return False  # Symlinks and submodules are not projected as ordinary tracked files.
    return True


STARGATE_REPO = "https://github.com/aiconsultancy/stargate.git"
STARGATE_API_PORT = 8484
# Fleet API browser origins: macOS Spaces, and the built-in Fleet Console's WebView2 origin on
# Windows, which Stargate stopped allowing by default in v0.41.0.
FLEET_API_ORIGINS = ["subspace://*", "https://subspace.fleet-console"]
# Exact serialised origins, or Stargate's whole-label * patterns, such as subspace://*.
CORS_ORIGIN = r"[a-z][a-z0-9+.-]*://[a-z0-9*](?:[a-z0-9*.-]*[a-z0-9*])?(?::[0-9]{1,5})?"
ERGO_ACCOUNT = r"[a-z][a-z0-9_-]{0,31}"
# fleet.json's sections, and those it must have.
FLEET_FIELDS = ("slug name officerNames rearAdmiral captains harness crew captainTools captainPeerMessages captainReviewPeers "
                "sharedBuildCapacity repositories fleetCheckout stakeholders usage usageGuard medical engineer irc stargate "
                "dashboard proxy agentsview api agentDispatch incidentMonitoring agentEgress operatorUsers toolchains "
                "systemPackages screenshots sucoReads mockupPreviews officerCode sites loopbackGateway nettAccess impeccable maintenance "
                "githubPolicy memory")
FLEET_REQUIRED = ("slug", "name", "rearAdmiral", "captains", "irc")
# The api section's fields, and the paths its base URL may have.
API_FIELDS = "url initiatives vmHost fleetApiUrl agentUrl enrolment channelStatus"
API_PATHS = ("", "/", "/api", "/api/")


def not_standard(slug, label, value, expected, plain=False):
    """Refusal for a renamed standard channel: every fleet keeps the standard names."""
    shown = value if isinstance(value, str) and len(value) <= 64 and value.isprintable() else "another name"
    return (f"{label} is {shown}, but it must be {expected}. Every fleet has the standard channels "
            f"{standard_channels.summary(slug, plain)}, and the desktop recognises them by name, so they cannot be "
            "renamed or dropped. Leave the setting out or use the standard name. Extra channels are welcome: "
            "seed them with irc.compose.channels on local IRC, register them on a shared server, or list them "
            "on an initiative.")


def source_repo(repo, label):
    # Source decoders use this module's HTTPS_GIT_URL; local inventory fixtures patch it here.
    return checked_name(repo, HTTPS_GIT_URL, f"{label} Git URL")


def source(value, label, repo):
    value = fields(value, label, "repo ref")
    repo = source_repo(value.get("repo", repo), label)
    ref = checked_name(value.get("ref"), COMMIT_SHA, f"{label} full commit SHA")
    return {"repo": repo, "ref": ref}


def officer_naming(value):
    """fleet.json's officerNames: plain or prefixed (the default, for fleets written before plain names)."""
    return checked_name(value, "|".join(standard_channels.NAMING), "officerNames (plain or prefixed)")


def api_config(value):
    """fleet.json's api section, parsed once for the installer and the inventory. Only whether the installer can give
    officers the Subspace API skill is runtime.require_api_skill's."""
    value = fields(value, "api", API_FIELDS, ["url"])
    base = url(value["url"], "API base URL", True, API_PATHS).rstrip("/")
    initiatives = value.get("initiatives", [])
    require(isinstance(initiatives, list), "API initiatives must be an array.")
    ids = [checked_name(item, UUID, "initiative UUID").lower() for item in initiatives]
    cfg = {"url": base if base.endswith("/api") else f"{base}/api", "initiatives": list(dict.fromkeys(ids))}
    if "vmHost" in value:
        cfg["vmHost"] = host(value["vmHost"], "api.vmHost")
    if value.get("enrolment") is not None:
        require(type(value["enrolment"]) is bool, "api.enrolment must be true or false.")
    if value.get("enrolment"):
        # A hosted API: officers enrol their own keys with the fleet's enrolment token, and Stargate signs their
        # requests; nothing names an agent by a header.
        require("agentUrl" not in value, "api.enrolment and api.agentUrl exclude each other: an enrolled fleet's "
                "officers reach the API through Stargate, never through an agent listener.")
        parts = urlsplit(base)
        cfg["origin"] = f"{parts.scheme}://{parts.netloc.lower()}"
        cfg["enrolment"] = True
    if value.get("channelStatus") is False:
        cfg["channelStatus"] = False
    elif "channelStatus" in value:
        require(cfg.get("enrolment"), "api.channelStatus requires signed officer access (api.enrolment).")
        status = fields(value["channelStatus"], "api.channelStatus", "intervalMinutes fleet enabled automatic")
        interval = status.get("intervalMinutes", 240)
        require(type(interval) is int and 1 <= interval <= 1440,
                "api.channelStatus.intervalMinutes must be a whole number from 1 to 1440.")
        settings = {"intervalMinutes": interval}
        if status.get("fleet") is not None:
            settings["fleet"] = checked_name(
                status["fleet"], r"[A-Za-z0-9][A-Za-z0-9-]{0,63}", "Channel status fleet slug or UUID")
            if re.fullmatch(UUID, settings["fleet"]):
                settings["fleet"] = settings["fleet"].lower()
            cfg["channelStatusFleet"] = settings["fleet"]
        automatic = boolean(status.get("automatic", False))
        cfg["channelStatusAssignedFleet"] = status.get("fleet") is None and ("fleet" in status or automatic)
        cfg["channelStatus"] = settings if boolean(status.get("enabled", True)) else False
    if "agentUrl" in value:
        # The API's agent-only listener, on this VM's loopback: agents name themselves there and need no token.
        agent_url = url(value["agentUrl"], "API agent listener URL", True, ("", "/"))
        require(urlsplit(agent_url).hostname in LOOPBACK_HOSTS,
                "api.agentUrl must be the agent listener on this VM's loopback.")
        cfg["agentMcpUrl"] = f"{agent_url.rstrip('/')}/mcp"
    if "fleetApiUrl" in value:
        # Where a desktop reaches Stargate's Fleet API, when not through the SSH tunnel's loopback end.
        try:
            cfg["fleetApiUrl"] = fleet_records.fleet_api_url(value["fleetApiUrl"], "api.fleetApiUrl")
        except fleet_records.Refused as error:
            raise Invalid(str(error)) from None
    return cfg


class FleetContext(namedtuple("FleetContext", "slug naming api")):
    """The rest of a fleet.json that irc_config() checks its irc section against: its slug, its officer naming
    (officer_naming: plain or prefixed) and its parsed api section (api_config), None for none."""

    @property
    def plain(self):
        return self.naming == "plain"

    @property
    def signed_api(self):
        return bool(self.api and self.api.get("enrolment"))


def fleet_document(value):
    """A readable fleet.json as an object of known sections with every required one present: the boundary every
    reader of it starts at. A file that is absent is the caller's, never this."""
    return fields(value, "fleet", FLEET_FIELDS, FLEET_REQUIRED)


def fleet_context(fleet):
    """The FleetContext of a fleet.json, after fleet_document(), derived once for the installer and the inventory, with
    the installer's messages."""
    fleet = fleet_document(fleet)
    slug = fleet_slug(fleet.get("slug"), "fleet slug")
    # Fleets written before plain names leave officerNames out, and keep their fleet-prefixed accounts and channels.
    naming = officer_naming(fleet.get("officerNames", "prefixed"))
    return FleetContext(slug, naming, api_config(fleet["api"]) if "api" in fleet else None)


def is_public_stargate(repo):
    if not isinstance(repo, str):
        return False
    scheme, _, path = repo.partition("://")
    host, _, project = path.partition("/")
    return f"{scheme.lower()}://{host.lower()}/{project.rstrip('/').removesuffix('.git')}.git" == STARGATE_REPO


def stargate_repo(repo, label):
    """The public Stargate repository in any spelling it is given, or another HTTPS Git URL with its scheme and host
    in lower case."""
    if is_public_stargate(repo):
        return STARGATE_REPO
    if isinstance(repo, str) and repo[:8].lower() == "https://":
        host, separator, path = repo[8:].partition("/")
        repo = f"https://{host.lower()}{separator}{path}"
    return source_repo(repo, label)


def stargate_source(value, label):
    """The Stargate source value names: its repository, the public one by default, and its ref, None when it names
    none, for the caller to decide."""
    return {"repo": stargate_repo(value.get("repo", STARGATE_REPO), label),
            "ref": checked_name(value["ref"], COMMIT_SHA, "Stargate source full commit SHA") if "ref" in value else None}


def stargate_config(value, label):
    """fleet.json's stargate section: its source (stargate_source) and its private Fleet API, or None for none."""
    stargate = fields(value, "stargate", "repo ref resolvedRef api")
    api = None
    if "api" in stargate:
        # Stargate's private Fleet API, on loopback for operators and their tunnels or proxies.
        options = fields(stargate["api"], "stargate.api", "port corsOrigins")
        origins = options.get("corsOrigins", FLEET_API_ORIGINS)
        require(isinstance(origins, list) and len(origins) <= 20, "stargate.api.corsOrigins must be an array.")
        for origin in origins:
            checked_name(origin, CORS_ORIGIN, "Fleet API CORS origin")
        api = {"port": port(options.get("port", STARGATE_API_PORT), "stargate.api.port"), "corsOrigins": origins}
    source = stargate_source(stargate, label)
    if "resolvedRef" in stargate and source["ref"] is None:
        require(is_public_stargate(source["repo"]), "A Stargate fork requires stargate.ref.")
        source["ref"] = checked_name(stargate["resolvedRef"], COMMIT_SHA, "stargate.resolvedRef")
    return {**source, "api": api}


def irc_config(value, context, check_files):
    """fleet.json's irc section, checked against the rest of the fleet (a FleetContext)."""
    slug, plain = context.slug, context.plain
    value = fields(value, "irc", "mode host port tls caFile allowedAccounts permissionSource commandChannel starbaseChannel advertise compose auth fleetAudit", ["mode"])
    mode = checked_name(value["mode"], r"local|remote", "IRC mode")
    if "fleetAudit" in value:
        boolean(value["fleetAudit"])  # Its default and channel depend on the whole fleet (runtime.fleet_audit_channel).
    tls = boolean(value.get("tls", mode == "remote"))
    require(mode == "local" or tls, "Remote IRC requires TLS.")
    auth = irc_auth(value, mode, tls)
    server_host = host(value.get("host", LOOPBACK if mode == "local" else None), "irc.host")
    server_port = port(value.get("port", 6697 if tls else 6667), "irc.port")
    if mode == "local":
        require(server_host == LOOPBACK, "Local fleet members use loopback IRC.")
    allowed = value.get("allowedAccounts", [])
    permissions_from_api = "permissionSource" in value
    if permissions_from_api:
        require(context.signed_api and value["permissionSource"] == "subspace",
                "irc.permissionSource must be subspace with signed API enrolment.")
        require(mode == "remote", "Subspace IRC permissions require a registered remote IRC server.")
        require(not allowed, "Subspace IRC permissions cannot be combined with irc.allowedAccounts.")
    require(isinstance(allowed, list) and (permissions_from_api or allowed) and len(allowed) <= 50,
            "Specify 1 to 50 allowed IRC accounts for standalone permissions.")
    for account in allowed:
        irc_account_name(account, "allowed IRC account")
    require(len({name.lower() for name in allowed}) == len(allowed), "Allowed IRC accounts must be unique.")
    irc = {
        "mode": mode, "host": server_host, "port": server_port, "tls": tls, "allowedAccounts": allowed,
        "starbaseChannel": standard_channels.starbase(slug), "commandChannel": standard_channels.command(slug),
        **({"permissionSource": "subspace"} if permissions_from_api else {}),
    }
    irc["auth"] = auth
    for key, label in (("starbaseChannel", "irc.starbaseChannel"), ("commandChannel", "irc.commandChannel")):
        if key in value:
            require(value[key] == irc[key], not_standard(slug, label, value[key], irc[key], plain))
    if "caFile" in value:
        require(tls, "IRC caFile requires TLS.")
        irc["caFile"] = absolute_file(value["caFile"], "irc.caFile", check_files)
    if "compose" in value:
        require(mode == "local", "IRC compose settings require local mode.")
    if mode == "local":
        compose = fields(value.get("compose", {}), "irc.compose", "repo ref payloadDerived tlsBind tlsPort tlsCert tlsKey serverName operator channels history localApiIrcHook", ["operator"])
        irc["compose"] = source({key: compose[key] for key in ("repo", "ref") if key in compose}, "IRC source", SUBSPACE_REPO)
        if boolean(compose.get("payloadDerived", False)):
            require("repo" not in compose, "irc.compose.payloadDerived cannot also specify a repository.")
            irc["compose"]["payloadDerived"] = True
        for key in ("tlsCert", "tlsKey", "localApiIrcHook"):
            if key in compose:
                irc["compose"][key] = absolute_file(compose[key], f"irc.compose.{key}", check_files)
        bind = ip(compose.get("tlsBind", LOOPBACK))
        require(bind == LOOPBACK or {"tlsCert", "tlsKey", "serverName"} <= compose.keys(), "An exposed IRC TLS listener requires tlsCert, tlsKey and serverName.")
        require(("tlsCert" in compose) == ("tlsKey" in compose), "Specify both IRC TLS files.")
        if tls:
            require("caFile" in irc and {"tlsCert", "tlsKey"} <= compose.keys()
                    and server_port == compose.get("tlsPort", 6697),
                    "Local TLS needs irc.caFile, irc.compose.tlsCert and irc.compose.tlsKey at irc.compose.tlsPort.")
        server_name = checked_name(
            compose.get("serverName", "irc.example.com"),
            r"[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*",
            "Ergo server name",
        )
        channels = compose.get("channels", [])
        require(isinstance(channels, list), "IRC compose channels must be an array.")
        irc["compose"].update(
            tlsBind=bind, tlsPort=port(compose.get("tlsPort", 6697), "irc.compose.tlsPort"),
            serverName=server_name, operator=checked_name(compose["operator"], ERGO_ACCOUNT, "Ergo operator account"),
            channels=[channel(name, "irc.compose.channels entry") for name in channels],
            history=history_config(compose.get("history", {})),
        )
    if "advertise" in value:
        advertised = fields(value["advertise"], "irc.advertise", "host port tls websocketUrl", ["host", "port", "tls"])
        irc["advertise"] = {"host": host(advertised["host"], "irc.advertise.host"),
                            "port": port(advertised["port"], "irc.advertise.port"), "tls": boolean(advertised["tls"])}
        require(not permissions_from_api or all(irc["advertise"][key] == irc[key] for key in ("host", "port", "tls")),
                "Subspace IRC permissions require the registered and gateway IRC endpoints to match.")
        if "websocketUrl" in advertised:
            irc["advertise"]["websocketUrl"] = url(advertised["websocketUrl"], "IRC WebSocket URL", True, websocket=True)
    return irc


def irc_auth(value, mode, tls):
    """How officers sign in to IRC: certificates (SASL EXTERNAL) by default on a remote server, else passwords."""
    auth = checked_name(value.get("auth", "certificate" if mode == "remote" else "password"), r"certificate|password",
                   "irc.auth (certificate or password)")
    if auth == "certificate":
        # Stargate takes exactly one of passwordEnv and clientPemFile per account, and clientPemFile needs TLS.
        require(tls, "IRC certificates (SASL EXTERNAL) need TLS: set irc.tls to true, or irc.auth to password.")
    return auth


def history_config(value):
    """Ergo's persistent history: SQLite in its volume, or a PostgreSQL database such as the API's."""
    value = fields(value, "irc.compose.history", "database host port user name network sslMode")
    database = checked_name(value.get("database", "sqlite"), r"sqlite|postgresql", "IRC history database (sqlite or postgresql)")
    if database == "sqlite":
        require(value.keys() <= {"database"}, "SQLite IRC history takes no connection settings.")
        return {"database": "sqlite"}
    require("host" in value, "PostgreSQL IRC history needs a host.")
    history = {
        "database": "postgresql", "host": host(value["host"], "irc.compose.history.host"),
        "port": port(value.get("port", 5432), "irc.compose.history.port"),
        "user": checked_name(value.get("user", "ergo"), r"[A-Za-z0-9_]{1,63}", "IRC history user"),
        "name": checked_name(value.get("name", "ergo_history"), r"[A-Za-z0-9_]{1,63}", "IRC history database name"),
        "sslMode": checked_name(value.get("sslMode", "disable"), r"disable|require|verify-ca|verify-full", "IRC history sslMode"),
    }
    if "network" in value:
        # An existing Docker network that reaches the database, such as the API's Compose network.
        history["network"] = checked_name(value["network"], r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", "IRC history Docker network")
    return history


def answers_stargate_prior(answers):
    """(the answers key, the prior source) of the Stargate source saved setup answers record: the value under stargate,
    whatever it is, for select_stargate_source() to judge, else the older stargateRef alone, as {"ref": ...}; and
    (None, {"ref": None}) when they record neither."""
    if "stargate" in answers:
        return "stargate", answers["stargate"]
    return ("stargateRef" if "stargateRef" in answers else None), {"ref": answers.get("stargateRef")}


def select_stargate_source(repo_override, ref_override, prior_source):
    """The Stargate source guided setup records ({repo, ref}): --stargate-repo and --stargate-ref over the prior
    source (the installed fleet.json's, else the saved answers'), whose ref is kept only for the same repository. A
    ref of None or latest selects the latest release, None here, which only the public repository has. Raises
    Invalid."""
    if repo_override is None:
        require(isinstance(prior_source, dict), "The Stargate source settings must be an object.")
        label = "Stargate source"
        repo = prior_source.get("repo", STARGATE_REPO)
        ref = prior_source.get("ref") if ref_override is None else ref_override
    else:
        label = "Stargate source (--stargate-repo)"
        repo, ref = repo_override, ref_override
        if ref is None and isinstance(prior_source, dict):
            try:
                prior_repo = stargate_repo(prior_source.get("repo", STARGATE_REPO), "Stargate source")
            except Invalid:
                prior_repo = None  # A broken declaration can be replaced, but cannot supply a pin.
            if prior_repo is not None and stargate_repo(repo, label) == prior_repo:
                ref = prior_source.get("ref")
    if ref not in (None, "latest"):
        return stargate_source({"repo": repo, "ref": ref}, label)
    repo = stargate_repo(repo, label)
    require(is_public_stargate(repo), f"Stargate repository {repo} requires --stargate-ref <full SHA>; "
            "latest release selection is only available for the public repository.")
    return {"repo": repo, "ref": None}


def sources_root(app):
    """Where the installer checks out each component at a revision."""
    return Path(app) / "src"


def source_checkout(app, name, ref):
    """The installer's checkout of component name at ref (checkout_source in install.sh, which builds the same)."""
    return sources_root(app) / f"{name}-{ref}"


# One of the installer's revision-addressed source checkouts: its component name, the commit SHA its path names, and
# its directory.
SourceCheckout = namedtuple("SourceCheckout", "name sha directory")


def parse_source_checkout(app, path):
    """The SourceCheckout at a full commit SHA that path is or lies in; None for none."""
    generation = re.fullmatch(
        rf"({re.escape(str(sources_root(app)))}/(stargate)-({COMMIT_SHA.pattern})-[0-9a-f]{{64}}-[a-zA-Z0-9_]+)(?:/.*)?",
        str(path).rstrip("/"))
    if generation:
        return SourceCheckout(generation[2], generation[3], generation[1])
    found = re.fullmatch(rf"({re.escape(str(sources_root(app)))}/([^/]+)-({COMMIT_SHA.pattern}))(?:/.*)?",
                         str(path).rstrip("/"))
    return SourceCheckout(found.group(2), found.group(3), found.group(1)) if found else None


def gateway_unit_argv(app, settings):
    """The command of a Stargate gateway unit, word by word: runtime.py's launcher on its settings file."""
    return [f"{app}/lib/runtime.py", "gateway", str(settings), "start"]


def parse_gateway_unit_argv(app, argv):
    """The absolute settings path of a gateway_unit_argv command; None for any other."""
    settings = argv[2] if len(argv) == 4 else None
    exact = settings and settings.startswith("/") and list(argv) == gateway_unit_argv(app, settings)
    return settings if exact else None


def gateway_group(member=None, shared=False):
    """The name of one of the installer's gateway groups, its settings file's and its unit's: the fleet's own gateway,
    the OpenCode officers' shared one (shared), or a Claude Agent SDK officer's own (member, its ID)."""
    return "gateway-opencode" if shared else f"gateway-agent-{member}" if member else "gateway"


def gateway_unit(member=None, shared=False):
    """The unit of a gateway group (gateway_group), as render names it."""
    return f"subspace-fleet-{gateway_group(member, shared)}.service"


# The installer's gateway units, every name gateway_unit gives: the one role the inventory identifies them by,
# whatever a unit's definition now says.
GATEWAY_UNIT = re.compile(rf"subspace-fleet-gateway(?:-opencode|-agent-{MEMBER_ID.pattern})?\.service")
# The installer's configuration directory (fleet_validate.ETC, runtime.ETC), and its unit lists in it
# (runtime.record_units): the units it installed, and those it retired, which a transition may still be running. The
# inventory takes its gateway roster from both; the repair daemon from the first. Tests that render patch all three
# together.
UNITS = ETC / "units"
RETIRED_UNITS = ETC / "retired-units"
# Finishes a planned restart after a boot (runtime.resume_unit).
RESUME_UNIT = "subspace-fleet-resume.service"
INSTALLER_UNIT = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,155}\.(?:service|timer|socket)")


def installed_unit_name(name):
    return bool(INSTALLER_UNIT.fullmatch(name) or name in ENGINEER_UNITS)


def encode_unit_list(names):
    """The installer's LF-delimited roster, with one full unit name per line."""
    names = tuple(names)
    require(all(installed_unit_name(name) for name in names), "Invalid name in the installer unit list.")
    return "".join(f"{name}\n" for name in names)


def decode_unit_list(text):
    """(Valid names in order, number of malformed lines); never treat other characters as line breaks."""
    lines = text.removesuffix("\n").split("\n") if text else ()
    valid = tuple(name for name in lines if installed_unit_name(name))
    return valid, len(lines) - len(valid)


# The fleet's directory under /run, emptied at boot: its sockets and launch records. One tmpfiles.d line remakes it.
RUN_ROOT = Path("/run/subspace-fleet")
# Where each gateway unit's launch is recorded as it starts (launch_record_command): root's, cleared on boot.
LAUNCH_RECORDS = RUN_ROOT / "launch"
LAUNCH_TIMEOUT = 10  # Seconds for ExecStartPre, never the gateway's own start budget.
INVOCATION = re.compile(r"[0-9a-f]{32}")
# A gateway unit's launch, as its ExecStartPre measured it (measure_launch): the start's invocation, the
# checkout, its HEAD and whether its tracked files matched it, and the identity of the Bun it was about to run
# (Identity: the file's device, inode, size and modification time in nanoseconds).
Launch = namedtuple("Launch", "invocation path head clean executable")
Identity = namedtuple("Identity", "device inode size modified")


def identity(info):
    """The Identity of a file from its stat result."""
    return Identity(info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)


def _checked_launch(invocation, path, head, clean, executable):
    require(isinstance(invocation, str) and INVOCATION.fullmatch(invocation)
            and isinstance(path, str) and plain_absolute(path)
            and isinstance(head, str) and COMMIT_SHA.fullmatch(head) and type(clean) is bool
            and isinstance(executable, (list, tuple)) and len(executable) == len(Identity._fields)
            and all(type(number) is int and number >= 0 for number in executable),
            "Invalid gateway launch record.")
    return Launch(invocation, path, head, clean, Identity(*executable))


def encode_launch(launch):
    """The launch record of a Launch."""
    return json.dumps(_checked_launch(launch.invocation, str(launch.path), *launch[2:])._asdict()) + "\n"


def decode_launch(text):
    """Read a launch record or refuse it without exposing its contents."""
    try:
        value = json.loads(text)
    except (ValueError, RecursionError):
        raise Invalid("Invalid gateway launch record.") from None
    require(isinstance(value, dict) and value.keys() == set(Launch._fields), "Invalid gateway launch record.")
    return _checked_launch(**value)


def launch_record(unit):
    """The path of the launch record for a gateway unit."""
    return LAUNCH_RECORDS / f"{unit}.json"


def launch_scratch(unit):
    """The root-only directory a gateway unit's launch measurement works in: one per unit, so that the next launch
    of the unit reclaims what a killed measurement left."""
    return LAUNCH_RECORDS / f".{unit}.scratch"


def measure_launch(checkout, invocation, app, runner=git_run, owners=None, scratch=None):
    """The Launch of a gateway unit from the installer's Stargate checkout, as its ExecStartPre measures it before
    the gateway starts; it writes nothing. The checkout must be a work tree at the commit its path names, with local
    changes known and its commit tracking STARGATE_MAIN, and everything the comparison walks and hashes, like the
    installer's Bun whose identity it records, changeable by owners (engineer_trust.INSTALLER_OWNERS unless given)
    alone. Otherwise Invalid says why, and there is no Launch. It measures the source revision the gateway launches
    from, its tracked files with the lockfile: the installed dependencies, the installer's derived output that its
    build receipt verifies, are not measured again, and a module loaded lazily after launch is not covered. Git works
    in scratch (engineer_git.read_repository) when given."""
    owners = engineer_trust.INSTALLER_OWNERS if owners is None else owners
    found = parse_source_checkout(app, checkout)
    require(found and found.name == "stargate" and found.directory == checkout and INVOCATION.fullmatch(invocation),
            "Record a gateway unit's launch of the installer's Stargate checkout, with systemd's INVOCATION_ID.")
    require(os.path.realpath(checkout) == checkout, "The gateway checkout must use its canonical installer path.")
    # A prepared generation launches its own sealed Bun; earlier checkouts use the installed shared binary.
    executable_path = (Path(checkout) / ".git/subspace-bun" if Path(checkout).name != f"stargate-{found.sha}"
                       else Path(app) / GATEWAY_BUN)
    bun, why = engineer_trust.walk(executable_path, owners)
    require(bun is not None, f"The installer's Bun cannot be certified: {why or 'it is missing'}.")
    try:
        executable = identity(os.fstat(bun))
    finally:
        os.close(bun)
    seen = read_repository(Path(checkout), owners, runner, certify=True, scratch=scratch)
    head = seen.head
    require(head.commit, f"The gateway checkout's HEAD is unknown: {head.why}.")
    require(seen.worktree, "The gateway checkout is a bare repository, with no work tree to measure.")
    require(head.commit == found.sha, "The gateway checkout's HEAD does not match its path.")
    require(head.local_changes is not None, f"The gateway checkout cannot be certified: {head.why}.")
    require(seen.tracked(STARGATE_MAIN), f"The gateway checkout's commit does not track {STARGATE_MAIN}.")
    return Launch(invocation, checkout, head.commit, not head.local_changes, executable)


def launch_record_command(app, checkout):
    """A gateway unit's ExecStartPre: as root (+), never failing the start (-), runtime.py records the launch of the
    unit (%n) from checkout."""
    return ["-+/usr/bin/timeout", "--signal=KILL", f"{LAUNCH_TIMEOUT}s", f"{app}/lib/runtime.py",
            "launch-record", "%n", str(checkout)]


def next_launch_path(settings):
    """The public next entrypoint beside a gateway's private settings."""
    return Path(settings).with_suffix(".next-launch.json")


def gateway_operands(entrypoint, verb, config):
    """The operands the installer's Bun runs a gateway with: the checkout's entrypoint, verb and its configuration."""
    return [str(entrypoint), *verb, "--config", str(config)]


def gateway_argv(app, entrypoint, verb, config):
    """What runtime.py's launcher execs for a gateway: the installer's Bun on gateway_operands."""
    return [str(Path(app) / GATEWAY_BUN), *gateway_operands(entrypoint, verb, config)]


def parse_gateway_argv(operands):
    """(entrypoint, verb, config) of the operands after the executable in a gateway_argv vector; None for any
    other."""
    if len(operands) < 3:
        return None
    entrypoint, verb, config = operands[0], tuple(operands[1:-2]), operands[-1]
    return (entrypoint, verb, config) if list(operands) == gateway_operands(entrypoint, verb, config) else None
