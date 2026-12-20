#!/usr/bin/python3
"""Run one Subspace IRC server (Ergo) that several fleets share.

With a shared server, every fleet keeps its own standard channels (Starbase,
fleet command and one ship channel per captain) on one network. The desktop
stays connected to that one network. Its fleet and initiative choices are
independent. Stargate on each fleet VM connects its agents to their channels
with their own SASL accounts. The shared server serves one organisation.

Commands (as root, through `subspace-setup irc-server`):
  setup [options]   install or update the server (the default command)
  add FILE|-        add or update a fleet from its irc-bundle.json and restart Ergo
  remove SLUG       stop seeding a fleet's accounts (existing accounts remain)
  refresh-hq        reconcile the private HQ roster from the API
  ca                print the server's TLS certificate for fleets and desktops
  secret ACCOUNT    print a human account's password
  hq ACCOUNT        print the HQ channel if the account has access
  status            show the fleets, humans and container state
"""

import argparse
from contextlib import ExitStack, contextmanager
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import ssl
import subprocess
import sys
import tempfile
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, HTTPSHandler, Request, build_opener

import fleet_setup
from fleet_setup import (PAYLOAD, SetupError, apply_lockdown, inner_deadline, password_file, privacy_audit, read_json,
                         require, run, say, setup_lock, write_json, write_private)
from host_upload import HostResults, summary_text
import setup_inputs
import standard_channels  # On the path through fleet_setup, from the installer's lib.

HERE = Path(__file__).resolve().parent
STATE = Path("/root/irc")
ETC = Path("/etc/subspace-irc")
SOURCE = Path("/opt/subspace/irc")
SYSTEMD = Path("/etc/systemd/system")
PROJECT = "subspace-irc"
ERGO_GID = 10001
ACCOUNT = re.compile(r"[a-z][a-z0-9_-]{0,31}")
CHANNEL = re.compile(r"#[^\s,:\x00-\x1f]{1,49}")
HOSTNAME = re.compile(r"[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+")
OPERATOR = "ircop"
ORG_HQ = "#org-hq"
CA_SECONDS = 60  # How long setup waits for Ergo's CA certificate before carrying it as an artifact error.
HQ_REFRESH = "subspace-irc-hq-refresh"
DB_PROJECT = "subspace-irc-db"
POSTGRES_IMAGE = "postgres:17.12-alpine@sha256:d3244e8ce3f165ee3c93d9c4a4b1d0fe48b3a89e2287b717fdcbbde92d405065"


def compose(*args, capture=False, check=True, timeout=None):
    return run("docker", "compose", "--project-name", PROJECT, "--project-directory", SOURCE,
               "--env-file", ETC / "compose.env", "-f", SOURCE / "compose.yaml", "-f", ETC / "override.yaml",
               *args, capture=capture, check=check, timeout=timeout)


def addresses():
    output = run("ip", "-o", "addr", "show", "scope", "global", capture=True)
    found = []
    for line in output.splitlines():
        parts = line.split()
        found.append((parts[1], parts[3].split("/")[0]))
    return found


PRIVATE_NETWORKS = [ipaddress.ip_network(network) for network in
                    ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7")]


def private_ip(value):
    """RFC 1918, carrier-grade NAT (Tailscale) or IPv6 unique local; never loopback or public."""
    try:
        address = ipaddress.ip_address(value)
    except ValueError:
        return False
    return any(address.version == network.version and address in network for network in PRIVATE_NETWORKS)


def gather(args, saved):
    interactive = sys.stdin.isatty() and not args.non_interactive
    answers = dict(saved)

    def ask(label, default):
        if not interactive:
            return default
        value = input(f"{label}{f' [{default}]' if default else ''}: ").strip()
        return value or default

    if args.server_name:
        answers["serverName"] = args.server_name.lower()
    elif "serverName" not in answers:
        answers["serverName"] = (ask("DNS name fleets and desktops use for this server (for example irc.example.ts.net)", "") or "").lower()
    if args.bind:
        answers["bind"] = args.bind
    elif "bind" not in answers:
        candidates = addresses()
        tailnet = [ip for name, ip in candidates if name == "tailscale0" and ":" not in ip]
        private = [ip for _, ip in candidates if private_ip(ip) and ":" not in ip]
        answers["bind"] = ask("Private address for the TLS listener", (tailnet or private or [""])[0])
    answers["port"] = args.port or answers.get("port", 6697)
    answers["history"] = args.history or answers.get("history", "postgresql")
    humans = [name.strip().lower() for name in (args.admin or "").split(",") if name.strip()]
    if getattr(args, "hq_all_operators", None) is not None:
        answers["hqAllOperators"] = args.hq_all_operators
    if humans:
        answers["hqAdmins"] = sorted(set(humans))
        answers["humans"] = sorted(set(answers.get("humans", [])) | set(humans))
    elif not answers.get("humans"):
        answers["humans"] = [(ask("Your IRC account name", "admiral") or "admiral").lower()]
        answers["hqAdmins"] = list(answers["humans"])
    for key, value in (("tlsCert", args.tls_cert), ("tlsKey", args.tls_key)):
        if value:
            answers[key] = value
    if args.auth_api_url and saved.get("authApiUrl") and not args.auth_api_token_file:
        old, new = (auth_api_origin(value) for value in (saved["authApiUrl"], args.auth_api_url))
        require((old.hostname, old.port or 443) == (new.hostname, new.port or 443),
                "Changing --auth-api-url to a different origin requires --auth-api-token-file.")
    if args.auth_api_url == "":
        for key in ("authApiUrl", "authApiTokenFile", "authApiCaFile"):
            answers.pop(key, None)
    for key, value in (("authApiUrl", args.auth_api_url), ("authApiTokenFile", args.auth_api_token_file),
                       ("authApiCaFile", args.auth_api_ca_file)):
        if value:
            answers[key] = value
    if args.auth_api_ca_file == "":
        answers.pop("authApiCaFile", None)
    answers["operator"] = args.operator or answers.get("operator") or os.environ.get("SUDO_USER") or ""
    answers["access"] = args.access or answers.get("access", "ssh")
    if args.ssh_from is not None:
        answers["sshFrom"] = [value.strip() for value in args.ssh_from.split(",") if value.strip()]
    answers.setdefault("sshFrom", [])
    if args.lockdown is not None:
        answers["lockdown"] = args.lockdown
    answers.setdefault("lockdown", True)
    return answers


def check(answers):
    require(HOSTNAME.fullmatch(answers["serverName"] or ""),
            "Give the server's DNS name with --server-name. Fleets verify its TLS certificate against that name.")
    require(private_ip(answers["bind"]),
            "Bind the TLS listener to a private address (RFC 1918, Tailscale 100.64.0.0/10 or IPv6 ULA) with --bind.")
    require(any(ip == answers["bind"] for _, ip in addresses()), f"No interface on this host has {answers['bind']}.")
    require(isinstance(answers["port"], int) and 1 <= answers["port"] <= 65535, "Invalid --port.")
    for human in answers["humans"]:
        require(ACCOUNT.fullmatch(human) and human != OPERATOR, f"Invalid IRC account {human}.")
    require(("tlsCert" in answers) == ("tlsKey" in answers), "Give both --tls-cert and --tls-key, or neither.")
    for key in ("tlsCert", "tlsKey"):
        if key in answers:
            require(Path(answers[key]).is_absolute() and Path(answers[key]).is_file(), f"{answers[key]} is not a file.")
    require(answers["operator"] and answers["operator"] != "root", "Pass --operator with the Linux login that SSHes in.")
    if answers.get("authApiUrl"):
        auth_api(answers)
    else:
        require(not (answers.get("authApiTokenFile") or answers.get("authApiCaFile")),
                "Configure --auth-api-url before the IRC hook token or CA file.")


def auth_api_origin(value):
    try:
        url = urlsplit(value)
        require(url.scheme == "https" and re.fullmatch(r"[A-Za-z0-9.-]+(?::[0-9]{1,5})?", url.netloc)
                and (url.port is None or url.port > 0) and url.path in ("", "/") and not (url.query or url.fragment),
                "--auth-api-url must be the Subspace API's HTTPS origin.")
    except ValueError:
        raise SetupError("--auth-api-url must be the Subspace API's HTTPS origin.") from None
    return url


def auth_api(answers):
    url = auth_api_origin(answers["authApiUrl"])
    token_path = answers.get("authApiTokenFile")
    require(token_path, "--auth-api-url requires --auth-api-token-file.")
    token = password_file(token_path, "--auth-api-token-file", "IRC auth hook token")
    require(re.fullmatch(r"[A-Za-z0-9_+/=-]{32,512}", token), "The IRC auth hook token has an invalid format.")
    ca = answers.get("authApiCaFile")
    require(not ca or (Path(ca).is_absolute() and Path(ca).is_file()),
            "--auth-api-ca-file must name an existing absolute file.")
    return f"https://{url.netloc}", token, ca


def generated():
    return read_json(STATE / "generated-secrets.json", {})


def password(key):
    values = generated()
    if key not in values:
        values[key] = secrets.token_hex(24)
        write_json(STATE / "generated-secrets.json", values)
    return values[key]


def ergo_file(path, text):
    """Write a file Ergo (UID and GID 10001) reads through a read-only bind mount."""
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    write_private(path, text)
    os.chown(path, 0, ERGO_GID)
    os.chmod(path, 0o440)


def database(answers):
    """Ergo's history in its own PostgreSQL container on this host (the default), or SQLite."""
    if answers["history"] != "postgresql":
        return None
    secret = password("ergo-history")
    # Readable by the database container's user; the 0700 directory keeps it private on the host.
    path = ETC / "db-password"
    write_private(path, secret)
    os.chmod(path, 0o444)
    spec = {
        "name": DB_PROJECT,
        "services": {"postgres": {
            "image": POSTGRES_IMAGE, "restart": "unless-stopped",
            "environment": {"POSTGRES_DB": "ergo_history", "POSTGRES_USER": "ergo", "POSTGRES_PASSWORD_FILE": "/run/secrets/db-password"},
            "volumes": ["subspace_irc_postgres:/var/lib/postgresql/data", f"{path}:/run/secrets/db-password:ro"],
            "healthcheck": {"test": ["CMD", "pg_isready", "-U", "ergo", "-d", "ergo_history"], "interval": "2s", "timeout": "3s", "retries": 30},
        }},
        "volumes": {"subspace_irc_postgres": {}},
    }
    write_private(ETC / "db-compose.json", json.dumps(spec, indent=2))
    run("docker", "compose", "-f", ETC / "db-compose.json", "up", "--detach", "--wait", "--wait-timeout", "120")
    return {"password": secret, "network": f"{DB_PROJECT}_default"}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def api_administrators(answers):
    """The IRC hook is scoped to one organisation and returns only account names."""
    if not answers.get("authApiUrl"):
        require("hqAdmins" in answers,
                "Run shared IRC setup with --admin and the existing administrator account names to enable HQ.")
        return set()
    return roster_accounts(read_api_roster(answers, "admins"))


def read_api_roster(answers, endpoint):
    url, token, ca = auth_api(answers)
    request = Request(f"{url}/api/v1/irc/org-hq/{endpoint}", headers={"Authorization": f"Bearer {token}"})
    try:
        context = ssl.create_default_context(cafile=ca)
        opener = build_opener(NoRedirect(), HTTPSHandler(context=context))
        with opener.open(request, timeout=15) as response:
            roster = json.loads(response.read(256 * 1024))
            require(isinstance(roster, dict), "The IRC auth API returned an invalid headquarters roster.")
            return roster
    except HTTPError as error:
        if error.code == 404 and endpoint == "roster":
            return None
    except (OSError, URLError, ValueError):
        pass
    raise SetupError("Could not read the headquarters roster from the IRC auth API.")


def roster_accounts(roster):
    names = roster.get("accounts") if isinstance(roster, dict) else None
    require(isinstance(names, list) and all(isinstance(name, str) and ACCOUNT.fullmatch(name) for name in names),
            "The IRC auth API returned an invalid headquarters roster.")
    return set(names)


def hq_access(answers, fleet_count):
    existing = bool(answers.get("hqEnabled"))
    enabled = existing or fleet_count > 1
    try:
        roster = read_api_roster(answers, "roster") if answers.get("authApiUrl") else None
    except SetupError:
        if enabled:
            raise
        say("HQ discovery is unavailable. The roster refresh will retry.")
        return None
    server = roster.get("server") if roster is not None else None
    if server is None:
        api_accounts = api_administrators(answers) if enabled else None
    else:
        require(isinstance(server, dict) and isinstance(server.get("host"), str)
                and type(server.get("port")) is int and 1 <= server["port"] <= 65535,
                "The IRC auth API returned an invalid headquarters server.")
        if (server["host"].lower(), server["port"]) != (
                answers["serverName"].strip("[]").lower(), answers["port"]):
            return api_administrators(answers) if existing else None
        api_accounts = roster_accounts(roster)
        multiple = roster.get("multipleFleets")
        require(isinstance(multiple, bool), "The IRC auth API returned an invalid headquarters fleet count.")
        enabled = enabled or multiple
    if enabled:
        answers["hqEnabled"] = True
        return api_accounts
    return None


def org_hq(answers, fleets, local_accounts, api_accounts):
    if api_accounts is None:
        return None
    admiral = {bundle.get("rearAdmiral") or bundle["accounts"][0]["name"] for bundle in fleets.values()}
    admins = set(answers.get("hqAdmins", []))
    operators = set(answers["humans"]) if answers.get("hqAllOperators") else set()
    # Existing local accounts are distinct identities from API-managed users.
    external = api_hq_accounts(api_accounts, local_accounts)
    return {"name": ORG_HQ, "topic": "Organisation headquarters",
            "privateAccounts": sorted(admiral | admins | operators | external),
            **({"apiAccounts": sorted(external)} if external else {})}


def api_hq_accounts(api_accounts, local_accounts):
    return api_accounts - local_accounts - {OPERATOR}


def render(answers, db, api_accounts, *, omit_fleet=None):
    fleets = {path.stem: read_json(path) for path in sorted((STATE / "fleets").glob("*.json"))
              if path.stem != omit_fleet}
    accounts, owners, channels = {}, {}, {}
    for human in answers["humans"]:
        accounts[human] = {"name": human, "password": password(f"irc-{human}")}
        owners[human] = "humans"
    for slug, bundle in fleets.items():
        for row in bundle["accounts"]:
            name = row["name"]
            require(name not in owners or owners[name] == slug,
                    f"IRC account {name} is claimed by both {owners.get(name)} and {slug}.")
            accounts[name], owners[name] = row, slug
        for row in bundle["channels"]:
            channels.setdefault(row["name"], row.get("topic", ""))
    channel_seed = [{"name": name, **({"topic": topic} if topic else {})}
                    for name, topic in sorted(channels.items())]
    hq = org_hq(answers, fleets, set(accounts), api_accounts)
    if hq:
        channel_seed.insert(0, hq)
    ergo_file(ETC / "accounts.json", json.dumps([accounts[name] for name in sorted(accounts)], indent=2))
    ergo_file(ETC / "channels.json", json.dumps(channel_seed, indent=2))
    ergo_file(ETC / "operator-password", password("irc-operator") + "\n")
    bind = f"[{answers['bind']}]" if ":" in answers["bind"] else answers["bind"]
    write_private(ETC / "compose.env", "".join(f"{key}={value}\n" for key, value in {
        "IRC_SERVER_NAME": answers["serverName"],
        "IRC_PLAIN_BIND": "127.0.0.1", "IRC_PLAIN_PORT": 6667,
        "IRC_TLS_BIND": bind, "IRC_TLS_PORT": answers["port"],
        "IRC_WS_BIND": "127.0.0.1", "IRC_WS_PORT": 8097,
    }.items()))
    volumes = [f"{ETC / 'accounts.json'}:/run/subspace/accounts.json:ro",
               f"{ETC / 'channels.json'}:/run/subspace/channels.json:ro",
               f"{ETC / 'operator-password'}:/run/subspace/operator-password:ro"]
    environment = {
        "IRC_ACCOUNTS_FILE": "/run/subspace/accounts.json", "IRC_CHANNELS_FILE": "/run/subspace/channels.json",
        "IRC_OPER_NAME": OPERATOR, "IRC_OPER_PASSWORD_FILE": "/run/subspace/operator-password",
    }
    if "tlsCert" in answers:
        for key, variable, name in (("tlsCert", "IRC_TLS_CERT", "fullchain.pem"), ("tlsKey", "IRC_TLS_KEY", "privkey.pem")):
            ergo_file(ETC / name, Path(answers[key]).read_text())
            volumes.append(f"{ETC / name}:/run/subspace/{name}:ro")
            environment[variable] = f"/run/subspace/{name}"
    if answers.get("authApiUrl"):
        url, token, ca = auth_api(answers)
        ergo_file(ETC / "auth-api-token", token + "\n")
        volumes.append(f"{ETC / 'auth-api-token'}:/run/subspace/auth-api-token:ro")
        environment.update(IRC_AUTH_API_URL=url, IRC_AUTH_API_TOKEN_FILE="/run/subspace/auth-api-token")
        if ca:
            ergo_file(ETC / "auth-api-ca.pem", Path(ca).read_text())
            volumes.append(f"{ETC / 'auth-api-ca.pem'}:/run/subspace/auth-api-ca.pem:ro")
            environment["IRC_AUTH_API_CA_FILE"] = "/run/subspace/auth-api-ca.pem"
    service = {"environment": environment, "volumes": volumes}
    override = {"services": {"irc": service}}
    environment["IRC_HISTORY_DATABASE"] = "postgresql" if db else "sqlite"
    if db:
        ergo_file(ETC / "history-password", db["password"])
        volumes.append(f"{ETC / 'history-password'}:/run/subspace/history-password:ro")
        environment.update({"IRC_POSTGRES_HOST": "postgres", "IRC_POSTGRES_PASSWORD_FILE": "/run/subspace/history-password"})
        service["networks"] = ["default", db["network"]]
        override["networks"] = {db["network"]: {"external": True}}
    write_private(ETC / "override.yaml", json.dumps(override, indent=2))
    return fleets


def restart():
    say("starting Ergo (fleets reconnect automatically)")
    compose("up", "--detach", "--wait", "--wait-timeout", "120", "--build", "--force-recreate")


def copy_owned(source, target):
    shutil.copy2(source, target)
    owner = os.stat(source)
    os.chown(target, owner.st_uid, owner.st_gid)


@contextmanager
def replace_directory(path, *, copy_previous=False):
    """Keep the original directory on its filesystem until activation succeeds."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=f".{path.name}-update-", dir=path.parent) as scratch:
        old = Path(scratch) / "previous"
        if path.exists():
            path.rename(old)
        try:
            if copy_previous:
                if old.exists():
                    shutil.copytree(old, path, symlinks=True, copy_function=copy_owned)
                else:
                    path.mkdir(mode=0o700)
            yield
        except BaseException:
            if path.exists():
                path.rename(Path(scratch) / "failed")
            if old.exists():
                old.rename(path)
            raise


@contextmanager
def update_service(*state_files, install_source=False):
    previous_service = (ETC / "override.yaml").is_file()
    answers_path = STATE / "answers.json"
    receipt = STATE / "hq-applied.json"
    previous_answers = read_json(answers_path)
    previous = {path: path.read_text() if path.exists() else None for path in state_files}
    attempted = None
    first_start_error = None

    def activate(answers):
        nonlocal attempted
        if previous_service:
            check_running_accounts()
        # A later refresh must know a room may hold grants as soon as Ergo can serve it.
        write_json(answers_path, answers)
        attempted = answers
        restart()

    # Invalidate the previous receipt before any change, including one whose
    # seed happens to match a roster from an earlier activation.
    receipt.unlink(missing_ok=True)
    try:
        with ExitStack() as rollback:
            rollback.enter_context(replace_directory(ETC, copy_previous=True))
            if install_source:
                rollback.enter_context(replace_directory(SOURCE))
            try:
                yield activate
            except BaseException as error:
                if previous_service or attempted is None or not attempted.get("authApiUrl"):
                    raise
                # The new container may have started. Keep its configuration for the timer to reconcile.
                first_start_error = error
    except BaseException:
        for path, saved in previous.items():
            if saved is not None:
                write_private(path, saved)
            else:
                path.unlink(missing_ok=True)
        if attempted is not None:
            if previous_answers is not None:
                if attempted.get("hqEnabled"):
                    previous_answers["hqEnabled"] = True
                write_json(answers_path, previous_answers)
            else:
                answers_path.unlink(missing_ok=True)
        if previous_service and attempted is not None:
            say("Restored the previous IRC configuration. Restarting Ergo with it.")
            restart()
        raise
    if first_start_error is not None:
        raise first_start_error
    if attempted is not None:
        write_json(receipt, hq_seed())


def running_account_collisions(accounts):
    if not accounts:
        return set()
    # The running container can outlive an interrupted rewrite of the Compose files.
    container = run("docker", "ps", "--filter", f"label=com.docker.compose.project={PROJECT}",
                    "--filter", "label=com.docker.compose.service=irc", "--quiet", capture=True)
    if not container:
        return set()
    # Use the new checker even when the running image predates HQ. Credentials
    # stay inside the container. Bootstrap checks any recorded account again.
    script = (PAYLOAD / "subspace-irc/check-api-accounts.py").read_text()
    result = run("docker", "exec", "-i", container, "timeout", "-k", "1", inner_deadline(30), "python3", "-I", "-",
                 "/ircd/ircd.db", json.dumps(sorted(accounts)), "--list-collisions",
                 capture=True, input_text=script, timeout=30)
    collisions = json.loads(result)
    require(isinstance(collisions, list) and all(isinstance(name, str) and name in accounts for name in collisions),
            "The IRC account checker returned an invalid list of HQ conflicts.")
    return set(collisions)


def hq_seed():
    return next((row for row in read_json(ETC / "channels.json", [])
                 if row["name"] == ORG_HQ), {})


def check_running_accounts():
    """Reject retained local accounts before Compose replaces the running server."""
    collisions = running_account_collisions(hq_seed().get("apiAccounts", []))
    require(not collisions, f"IRC accounts with local credentials cannot be granted API HQ access: "
                            f"{', '.join(sorted(collisions))}")


def refresh_hq():
    answers = read_json(STATE / "answers.json", {})
    seed = hq_seed()
    applied = read_json(STATE / "hq-applied.json", None)
    if not answers.get("authApiUrl") and (not answers.get("hqEnabled") or applied == seed):
        return
    api_accounts = hq_access(answers, len(list((STATE / "fleets").glob("*.json"))))
    if api_accounts is None:
        return
    local = {row["name"] for row in read_json(ETC / "accounts.json", [])}
    current = set(seed.get("apiAccounts", []))
    desired = api_hq_accounts(api_accounts, local)
    if seed and desired == current and applied == seed:
        return
    collisions = running_account_collisions(desired)
    if collisions:
        say(f"HQ skipped API members with local IRC credentials: {', '.join(sorted(collisions))}")
    safe = desired - collisions
    if not seed or safe != current or applied != seed:
        with update_service() as activate:
            render(answers, database(answers), safe)
            activate(answers)


def configure_hq_refresh(enabled):
    timer = f"{HQ_REFRESH}.timer"
    if not enabled:
        if (SYSTEMD / timer).is_file():
            run("systemctl", "disable", "--now", timer)
        return
    write_private(SYSTEMD / f"{HQ_REFRESH}.service", """[Unit]
Description=Reconcile the Subspace IRC headquarters roster
After=network-online.target docker.service

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/subspace-setup irc-server refresh-hq
""", mode=0o644)
    write_private(SYSTEMD / timer, """[Unit]
Description=Refresh the Subspace IRC headquarters roster every five minutes

[Timer]
OnActiveSec=5min
OnUnitInactiveSec=5min
AccuracySec=1s

[Install]
WantedBy=timers.target
""", mode=0o644)
    run("systemctl", "daemon-reload")
    run("systemctl", "enable", "--now", timer)


def setup(args, host):
    """Set the shared IRC server up and return its summary values; host, the run's HostResults, collects the
    server's CA certificate and the privacy audit."""
    require(os.geteuid() == 0, "Run as root (sudo).")
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    (STATE / "fleets").mkdir(mode=0o700, exist_ok=True)
    answers = gather(args, read_json(STATE / "answers.json", {}))
    check(answers)
    api_accounts = hq_access(answers, len(list((STATE / "fleets").glob("*.json"))))
    run(HERE / "docker.sh")
    api_refresh = bool(answers.get("authApiUrl"))
    if api_refresh:
        configure_hq_refresh(True)
    with update_service(install_source=True) as activate:
        shutil.copytree(PAYLOAD / "subspace-irc", SOURCE, ignore=shutil.ignore_patterns(".env", "__pycache__"))
        # No agents run here, but keep everyone but root and the operator off cloud metadata from the start.
        run(HERE / "lockdown.sh", "isolate", "--operator", answers["operator"], "--protect-metadata")
        render(answers, database(answers), api_accounts)
        activate(answers)
    if not api_refresh:
        configure_hq_refresh(False)
    # Before the lockdown's rollback timer starts, with a time limit: a CA that cannot be read is carried as an error,
    # so the host still confirms the lockdown.
    host.artifact("ca.pem", lambda: certificate(CA_SECONDS))
    lockdown_id = ""
    if answers["lockdown"]:
        command = [HERE / "lockdown.sh", "apply", "--operator", answers["operator"], "--allow-port", str(answers["port"]),
                   "--protect-metadata"]
        for address in answers["sshFrom"]:
            command += ["--ssh-from", address]
        if answers["access"] in ("tailscale", "cloudflare"):
            command.append(f"--{answers['access']}")
        lockdown_id = apply_lockdown(host, command, run)
    else:
        host.confirmation(None)
    values = {
        "SUBSPACE_IRC_HOST": answers["serverName"], "SUBSPACE_IRC_PORT": answers["port"], "SUBSPACE_IRC_TLS": 1,
        "SUBSPACE_IRC_SELF_SIGNED": 0 if "tlsCert" in answers else 1,
        "SUBSPACE_IRC_CERTIFICATE_SEEDS": 1,
        "SUBSPACE_IRC_HUMANS": " ".join(answers["humans"]), "SUBSPACE_OPERATOR": answers["operator"],
        "SUBSPACE_LOCKDOWN": 1 if answers["lockdown"] else 0, "SUBSPACE_LOCKDOWN_ID": lockdown_id,
    }
    write_private(STATE / "summary.env", summary_text(values))
    privacy_audit(host, "WARNING: the privacy audit found problems (FAIL lines above). Fix them before adding fleets.")
    run("sync")  # Persist the CA, summary and lockdown before the host reads them.
    host.finish(values)  # The host's results, and the end of the deadline: what follows is informational.
    say(f"shared IRC server {answers['serverName']}:{answers['port']} (TLS) is up on {answers['bind']}.")
    say("add each fleet with 'subspace-setup irc-server add <irc-bundle.json>' (the host installer does this).")
    return values


def add(source):
    answers = read_json(STATE / "answers.json")
    require(answers, "Set the server up first.")
    text = sys.stdin.read() if source == "-" else Path(source).read_text()
    bundle = json.loads(text)
    slug = bundle.get("fleet", "")
    require(re.fullmatch(r"[a-z0-9][a-z0-9-]{0,34}", slug), "The bundle has no valid fleet ID.")
    for row in bundle.get("accounts", []):
        require(ACCOUNT.fullmatch(row.get("name", "")) and row["name"] not in answers["humans"] and row["name"] != OPERATOR,
                f"Invalid or reserved fleet account {row.get('name')}.")
        if "fingerprint" in row:
            require(row.keys() == {"name", "fingerprint"} and isinstance(row["fingerprint"], str)
                    and re.fullmatch(r"[0-9a-f]{64}", row["fingerprint"]), f"Invalid fingerprint for {row['name']}.")
        else:
            require(row.keys() == {"name", "password"} and isinstance(row["password"], str)
                    and 1 <= len(row["password"].encode()) <= 72 and not re.search(r"\s", row["password"]),
                    f"Invalid password for {row['name']}.")
    accounts = bundle.get("accounts", [])
    require(accounts, "The fleet bundle has no officer accounts.")
    rear = bundle.get("rearAdmiral", accounts[0]["name"])
    require(rear == accounts[0]["name"], "The fleet bundle must list the rear admiral's account first.")
    for row in bundle.get("channels", []):
        name = row.get("name", "")
        require(CHANNEL.fullmatch(name) and name.lower() != ORG_HQ, f"Invalid or reserved channel {name}.")
    names = {row["name"] for row in bundle.get("channels", [])}
    require(set(standard_channels.standard(slug, [])) <= names,
            f"The bundle for fleet {slug} lacks its standard channels ({standard_channels.summary(slug)}). "
            "Make the bundle again with this version of subspace-setup.")
    conflicts(slug, bundle)
    humans = [name for name in bundle.get("humans", []) if ACCOUNT.fullmatch(name)]
    missing = [name for name in humans if name not in answers["humans"]]
    path = STATE / "fleets" / f"{slug}.json"
    fleet_count = len(list((STATE / "fleets").glob("*.json")))
    api_accounts = hq_access(answers, fleet_count + (not path.is_file()))
    if missing:
        answers["humans"] = sorted(set(answers["humans"]) | set(missing))
    with update_service(path) as activate:
        write_json(path, {**{key: bundle[key] for key in ("fleet", "accounts", "channels")},
                          "rearAdmiral": rear})
        render(answers, database(answers), api_accounts)
        activate(answers)
    if missing:
        say(f"added human account(s) {', '.join(missing)}; read a password with 'subspace-setup irc-server secret <account>'")
    say(f"fleet {slug} added: {len(bundle['accounts'])} accounts, {len(bundle['channels'])} channels.")


def conflicts(slug, bundle):
    """Refuse a bundle that would take another fleet's accounts or change this fleet's credentials."""
    accounts = {row["name"] for row in bundle["accounts"]}
    for path in sorted((STATE / "fleets").glob("*.json")):
        accounts |= {row["name"] for row in read_json(path).get("accounts", []) if path.stem != slug}
    for human in bundle.get("humans", []):
        require(human not in accounts, f"Human account {human} would clash with a fleet agent's account.")
    for path in sorted((STATE / "fleets").glob("*.json")):
        other = read_json(path)
        saved = {row["name"]: row for row in other.get("accounts", [])}
        for row in bundle["accounts"]:
            if row["name"] not in saved:
                continue
            require(path.stem == slug, f"IRC account {row['name']} already belongs to fleet {path.stem}.")
            require(saved[row["name"]] == row,
                    f"Fleet {slug} is already on this server with other credentials, so a VM with the same fleet "
                    "ID was set up again. Give the new fleet a different ID, or remove the old fleet "
                    f"('subspace-setup irc-server remove {slug}') and drop its accounts in Ergo first.")


def remove(slug):
    path = STATE / "fleets" / f"{slug}.json"
    require(path.is_file(), f"No fleet {slug} on this server.")
    answers = read_json(STATE / "answers.json")
    fleet_count = len(list((STATE / "fleets").glob("*.json"))) - 1
    api_accounts = hq_access(answers, fleet_count)
    with update_service(path) as activate:
        render(answers, database(answers), api_accounts, omit_fleet=slug)
        path.unlink()
        activate(answers)
    say(f"fleet {slug} removed from the seed list. Its accounts remain in Ergo until you drop them with NickServ.")


def certificate(timeout=None):
    """The server's CA certificate: its given chain, or Ergo's own, read within timeout seconds if given."""
    answers = read_json(STATE / "answers.json", {})
    if "tlsCert" in answers:
        return Path(answers["tlsCert"]).read_text()
    deadline = ("timeout", "-k", "1", inner_deadline(timeout)) if timeout is not None else ()
    return compose("exec", "-T", "irc", *deadline, "openssl", "x509", "-in", "/ircd/local-tls.pem", capture=True,
                   timeout=timeout) + "\n"


def main(argv):
    command = argv[0] if argv and not argv[0].startswith("-") else "setup"
    rest = argv[1:] if argv and not argv[0].startswith("-") else argv
    if command == "setup":
        parser = argparse.ArgumentParser(prog="subspace-setup irc-server")
        parser.add_argument("--server-name", help="DNS name fleets and desktops use, for example irc.example.ts.net")
        parser.add_argument("--bind", help="private address for the TLS listener (default: the Tailscale or private address)")
        parser.add_argument("--port", type=int, help="TLS port (default 6697)")
        parser.add_argument("--history", choices=["postgresql", "sqlite"],
                            help="where Ergo keeps history: its own PostgreSQL container (default) or SQLite in its volume")
        parser.add_argument("--admin", help="comma-separated human IRC accounts (default admiral)")
        parser.add_argument("--hq-all-operators", action=argparse.BooleanOptionalAction, default=None,
                            help="include all locally provisioned human operators in the organisation HQ")
        parser.add_argument("--tls-cert", help="absolute path to a certificate chain for the server name")
        parser.add_argument("--tls-key", help="absolute path to its private key")
        parser.add_argument("--auth-api-url", help="HTTPS origin of the API that verifies IRC sign-in; '' disables it")
        parser.add_argument("--auth-api-token-file", help="root-only file on this VM containing the API's IRC hook token")
        parser.add_argument("--auth-api-ca-file", help="PEM CA file when the IRC server does not trust the API's TLS certificate")
        parser.add_argument("--operator", help="Linux login that may SSH in (default: the sudo user)")
        parser.add_argument("--access", choices=["ssh", "tailscale", "cloudflare"])
        parser.add_argument("--ssh-from", help="comma-separated addresses or CIDRs allowed to SSH in")
        parser.add_argument("--no-lockdown", dest="lockdown", action="store_false", default=None)
        parser.add_argument("--non-interactive", action="store_true")
        args = parser.parse_args(rest)
        with setup_lock():
            with HostResults.from_environment(fleet_setup.SECRET_OWNER) as host:
                setup(args, host)
    elif command == "add":
        require(len(rest) == 1, "Usage: subspace-setup irc-server add FILE|-")
        with setup_lock():
            add(rest[0])
    elif command == "remove":
        require(len(rest) == 1, "Usage: subspace-setup irc-server remove SLUG")
        with setup_lock():
            remove(rest[0])
    elif command == "ca":
        sys.stdout.write(certificate())
    elif command == "secret":
        require(len(rest) == 1, "Usage: subspace-setup irc-server secret ACCOUNT")
        answers = read_json(STATE / "answers.json", {})
        require(rest[0] in answers.get("humans", []), f"{rest[0]} is not a human account on this server.")
        sys.stdout.write(generated()[f"irc-{rest[0]}"] + "\n")
    elif command == "hq":
        require(len(rest) == 1, "Usage: subspace-setup irc-server hq ACCOUNT")
        if rest[0] in hq_seed().get("privateAccounts", []):
            print(ORG_HQ)
    elif command == "refresh-hq":
        require(not rest, "Usage: subspace-setup irc-server refresh-hq")
        with setup_lock():
            refresh_hq()
    elif command == "status":
        answers = read_json(STATE / "answers.json", {})
        print(f"server: {answers.get('serverName')}:{answers.get('port')} on {answers.get('bind')}")
        print(f"humans: {' '.join(answers.get('humans', []))}")
        print(f"fleets: {' '.join(path.stem for path in sorted((STATE / 'fleets').glob('*.json'))) or 'none'}")
        compose("ps", check=False)
    else:
        raise SetupError(f"Unknown irc-server command {command}.")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except (SetupError, setup_inputs.Refused) as error:
        sys.exit(f"subspace-setup: {error}")
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f"subspace-setup: {error}")
