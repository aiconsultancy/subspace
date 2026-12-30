#!/usr/bin/python3
"""Set up a Subspace fleet on this VM from a handful of answers.

Runs as root on the fleet VM, normally through `subspace-setup`, which the
host installer (`install.sh` or `install.ps1` at the repository root) calls
over SSH. It:

1. saves the answers and writes the fleet installer's inputs under
   /root/fleet (fleet.json, fleet.secrets.json and the API environment);
2. generates every password and key on this VM, optionally keeping them in
   Azure Key Vault through the VM's managed identity;
3. runs the fleet installer (Stargate, CLIProxyAPI, OpenCode, AgentsView, the
   agents' Linux users and local Ergo IRC);
4. starts the Subspace API and PostgreSQL on loopback (or the API alone against an
   existing PostgreSQL, --database-url-file, migrating it only with --migrate), signs the admin in
   first so they become the organisation administrator, seeds demo data on
   request, creates an initiative for the fleet and registers the fleet, its
   standard channels, a ship per captain and the rear admiral's and captains'
   agent records (lib/fleet_records.py);
5. enables Stargate's Fleet API when the pinned Stargate has it, and agent
   dispatch when asked (off by default), which acts as the rear admiral's own
   agent identity: through its signed access on a fleet set up for
   workstation pairing or with decision outcome DMs, otherwise with a
   development token setup gives the rear admiral's gateway;
6. locks the VM down (see lockdown.sh) and writes a non-secret summary that
   the host reads.

Re-running reuses the saved answers and secrets, so it is safe to run again
after a failure or to change a setting.
"""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import contextlib
import copy
from dataclasses import dataclass
import hashlib
from ipaddress import ip_address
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
import stat
import subprocess
import sys
import tempfile
import time
from typing import NamedTuple
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener, urlopen

HERE = Path(__file__).resolve().parent
PAYLOAD = HERE.parents[1]
INSTALLER = PAYLOAD / "subspace-installer"
# The standard fleet channels are defined once, beside the fleet installer that enforces them.
sys.path.insert(0, str(HERE.parent / "lib"))
import engineer_install  # noqa: E402
from fleet_validate import ERGO_SERVICE_NAMES  # noqa: E402
from installer_io import INSTALL_LOCK as INSTALLER_LOCK  # noqa: E402
import fleet_records  # noqa: E402
import fleet_sections  # noqa: E402
import fleet_validate  # noqa: E402
import host_upload  # noqa: E402
import irc_accounts  # noqa: E402
import memory  # noqa: E402
import mockups  # noqa: E402
import pairing_setup  # noqa: E402
import postgres_check  # noqa: E402
import private_network  # noqa: E402
import setup_inputs  # noqa: E402
import runtime  # noqa: E402
import stargate_source  # noqa: E402
import standard_channels  # noqa: E402
import toolchains  # noqa: E402
import web  # noqa: E402
INPUTS = Path("/root/fleet")
# One guided setup at a time (setup_lock).
SETUP_LOCK = Path("/run/subspace-setup.lock")
# The published inputs' guard, while a real run that has published goes on.
GUARD = None
API_DIR = Path("/opt/subspace/api")
FLEET_APP = Path("/opt/subspace-fleet")
FLEET_ETC = Path("/etc/subspace-fleet")
API_PROJECT = "subspace-api"
API_PORT = runtime.SUBSPACE_API_PORT
API_IRC_MOUNT = "/run/subspace-managed-irc"
API_IRC_HOOK_SETTINGS = {"IRC_AUTH_ORGANISATION", "IRC_AUTH_SERVERS", "IRC_AUTH_HOOK_TOKEN",
                         "IRC_AUTH_HOOK_TOKEN_FILE", "IRC_CREDENTIAL_SECRET", "IRC_CREDENTIAL_SECRET_FILE"}
# The API's agent-only listener: a fleet agent names itself in a header there and needs no token. It serves no
# sign-in or administrator route, so unlike API_PORT the agents' Linux users may reach it.
AGENT_API_PORT = runtime.SUBSPACE_AGENT_API_PORT
SIGNED_LOCAL_API = "# subspace-setup: signed local officer access selected"
STARGATE_API_PORT = fleet_sections.STARGATE_API_PORT
OUTBOUND_TIMEOUT = 8
LOOPBACK = "127.0.0.1"
IRC_PLAIN = 6667
IRC_TLS = 6697
DASHBOARD = 8070
AGENTSVIEW = 8080
OPERATOR_ACCOUNT = "ircop"
RESERVED = ERGO_SERVICE_NAMES | {"root", "admin", "operator", "ircop"}
NAME_ID = re.compile(r"[a-z][a-z0-9-]{0,15}")
SLUG = re.compile(r"[a-z0-9][a-z0-9-]{0,19}")
ACCOUNT = re.compile(r"[a-z][a-z0-9-]{0,23}")
EMAIL = re.compile(r"[^\s@]+@[^\s@]+\.[^\s@]+")
ORG = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")
JWT = re.compile(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")
UUID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
VAULT = re.compile(r"[a-zA-Z][a-zA-Z0-9-]{1,22}[a-zA-Z0-9]")
# The local demo's overlay node (vm/local-demo-network.sh), which forwards the overlay's HTTPS port to the
# fleet's web server, the only account besides root and the operators that may reach the demo API's site.
LOCAL_DEMO_NETWORK_USER = runtime.DEMO_OVERLAY_USER
LOCAL_DEMO_CA = ("local-demo-ca.crt", "local-demo-ca.key")
LOCAL_DEMO_CONTROL_CA = Path("/etc/subspace-local-network/control.crt")
LOCAL_DEMO_LEAF_DAYS = 825
LOCAL_DEMO_RENEW_SECONDS = 30 * 86400
LOCAL_DEMO_API_TLS = ("local-demo-api.crt", "local-demo-api.key")
LOCAL_DEMO_SITE = {
    "name": "local-demo-api", "hosts": ["api.subspace.test"], "address": "127.0.0.1", "port": 18444,
    "overlayUser": LOCAL_DEMO_NETWORK_USER, "upstream": "api", "certificate": LOCAL_DEMO_API_TLS[0],
    "key": LOCAL_DEMO_API_TLS[1], "allow": ["127.0.0.1/32"],
}
LINUX_USER = re.compile(r"[a-z_][a-z0-9_.-]{0,31}")
# Development sign-in is only the default: an operator who switches the API to production sign-in keeps it.
DEV_AUTH = {"AUTH_PROVIDERS": "dev", "ENABLE_DEV_AUTH": "true", "NODE_ENV": "development"}
# Stand-ins, shaped as bearer JWTs, for the tokens a real run gets from the API: the installer checks inputs that
# name the API before the API runs (planned_inputs), and the dry run never signs in.
CIDR = re.compile(r"[0-9a-fA-F:.]+(?:/[0-9]{1,3})?")
# Agent dispatch: what switching it on does, in the words the prompt and the summary use.
DISPATCH_SUMMARY = ("issues flagged Ready for agents are offered to the captains in fleet command, and issues "
                    "assigned to a captain are announced to it there")
# The fleet installer's repository IDs (also Stargate crew project keys) and its crew limit of nine repositories.
REPO_ID = re.compile(r"[a-z][a-z0-9_-]{0,39}")
MAX_REPOSITORIES = 9
# A crew member's model ID, as the fleet installer accepts it (runtime.MODEL).
CREW_MODEL = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._/:#-]{0,127}")
# An officer's model ID and reasoning effort (runtime.harness_config checks the effort against the model).
OFFICER_MODEL = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._/:-]{0,127}")
EFFORTS = ("low", "medium", "high", "xhigh", "max")
# The officers' model before each role had its own default. A fleet set up then keeps it until it chooses.
LEGACY_OFFICER_MODEL = "gpt-5.4"
# Write new crew defaults to fleet.json. Older fleets that omitted the model keep the installer's legacy fallback.
CREW_MODEL_DEFAULTS = {"claude": "claude-opus-5-6", "codex": "gpt-6.2-sol"}
# The API on this VM against an existing PostgreSQL (--database-url-file). The URL file is root's alone; the URL
# is written only to the root-only api.env, single-quoted so Compose takes it literally, hence no quote in it.
DATABASE_URL_TEXT = re.compile(r"[A-Za-z0-9._~:/?#\[\]@!$&()*+,;=%-]+")
DATABASE_URL_MAX = 4096
SECRET_OWNER = 0  # root
# A CA certificate the API trusts for that server (--database-ca-file): public, so mounted read-only for the
# API's own user. The API's PostgreSQL driver ignores the URL's sslrootcert, so Bun's NODE_EXTRA_CA_CERTS adds it.
DATABASE_CA = "/etc/subspace/database-ca.pem"
# The exit code of the API's `scripts/migrate.ts --check` when the database lacks migrations the API needs.
MIGRATIONS_PENDING = 3
MIGRATIONS_LOCK_BUSY = 4
MIGRATIONS_INVALID_CONFIGURATION = 5
MIGRATIONS_CLIENTS_PRESENT = 6
API_ENV_ASSIGNMENT = re.compile(r"[ \t]*(?:export[ \t]+)?([\w.\[\]-]+)[ \t]*(?:[=:][ \t]*(.*))?\Z")
MIGRATION_RETRY_SETTING = "SUBSPACE_MIGRATION_LOCK_RETRY_SECONDS"
DEFAULT_MIGRATION_RETRY_SECONDS = 300  # Matches the API's default and Compose environment.
# The fleet's toolchains as the person confirmed them, each with where it came from, beside answers.json: what
# fleet.json's toolchains and systemPackages are written from, the repositories detection has proposed from, what
# was declined, and a proposal waiting for an answer.
TOOLCHAIN_RECORD = "toolchains.json"
# The inputs setup checks with the fleet installer (its configuration, credentials and secrets directory), the record
# fleet.json is built from and the folders fleet.json names in the inputs (local IRC's TLS and the API's IRC hook
# token): once a run has published, setup reads and writes them only through GUARD, until it applies the prepared
# install, which reads none of them.
FLEET_CONFIG, FLEET_SECRETS, SECRETS_DIR = "fleet.json", "fleet.secrets.json", "fleet.secrets"
INSTALL_INPUTS = (FLEET_CONFIG, FLEET_SECRETS, SECRETS_DIR, TOOLCHAIN_RECORD, "irc-tls", "api-irc-auth",
                  host_upload.HOST_INPUTS)
# Where detection reads the repositories: the rear admiral's reference checkouts, which hold every repository,
# private ones included, as the mirror service refreshes them. Officers' homes hold their per-user tools.
REFERENCES = Path("/var/lib/subspace-fleet/references")
AGENT_HOMES = Path("/var/lib/subspace-fleet/agents")


class SetupError(Exception):
    pass


class PostActivationError(SetupError):
    """A failure after the new Stargate gateway became active: retried by running setup again, never rolled back."""


class CleanupIncompleteError(SetupError):
    """A failure before the commit point whose candidate gateways the installer could not confirm stopped: the
    metadata revocations stay in place until they are."""


class ApiError(SetupError):
    def __init__(self, message, status, detail=""):
        super().__init__(message + (f" {detail}" if detail else ""))
        self.status = status
        self.detail = detail


def problem_detail(error):
    """The detail of an API problem response, one line of at most 400 characters, or ''."""
    try:
        detail = json.load(error).get("detail")
    except (ValueError, AttributeError, OSError):
        return ""
    return " ".join(str(detail).split())[:400] if isinstance(detail, str) else ""


def say(message):
    print(f"subspace-setup: {message}", flush=True)


def require(condition, message):
    if not condition:
        raise SetupError(message)


def ident(name, label):
    value = re.sub(r"[^a-z0-9]+", "-", name.strip().lower()).strip("-")
    require(NAME_ID.fullmatch(value) and not value.startswith("fleet-"),
            f"{label} '{name}' needs a short name that starts with a letter (at most 16 letters, digits or hyphens).")
    return value


def guarded(path, wrote=False):
    """From publishing to the installer's copy, every read and write of the inputs the install is built from goes
    through the guard (setup_inputs.Guard): a change setup did not make is refused before setup uses it."""
    if GUARD:
        GUARD.wrote(path) if wrote else GUARD.verify(path)


def set_mode(path, mode):
    """chmod path, through the guard (a file or folder of the inputs the install is built from)."""
    guarded(path)
    os.chmod(path, mode)
    guarded(path, wrote=True)


def read_json(path, default=None):
    guarded(path)
    try:
        return json.loads(Path(path).read_text())
    except FileNotFoundError:
        return default


def write_private(path, text, mode=0o600):
    """Write path atomically with its final mode (0600 unless given), through the guard."""
    path = Path(path)
    guarded(path)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as handle:
        os.fchmod(handle.fileno(), mode)
        handle.write(text)
        temporary = handle.name
    guarded(path)
    os.replace(temporary, path)
    guarded(path, wrote=True)


def json_text(data):
    return json.dumps(data, indent=2, sort_keys=False) + "\n"


def write_json(path, data):
    write_private(path, json_text(data))


def run(*args, check=True, capture=False, env=None, input_text=None, timeout=None, keep_stdin=True, cwd=None,
        pass_fds=(), host=None):
    """keep_stdin=False gives the command no standard input (unless input_text is its input), so it cannot read
    on from setup's own: a script piped to 'subspace-setup token' over SSH, say."""
    stdin = subprocess.DEVNULL if input_text is None and not keep_stdin else None
    argv = [str(arg) for arg in args]
    stdout = subprocess.PIPE if capture else None
    if timeout is None:
        result = subprocess.run(argv, check=False, text=True, env=env, input=input_text, stdin=stdin, stdout=stdout,
                                cwd=cwd, pass_fds=pass_fds)
    else:
        require(host is None or not host.armed, "A timed setup command cannot leave the lockdown watchdog's process group.")
        with subprocess.Popen(argv, text=True, env=env, stdin=subprocess.PIPE if input_text is not None else stdin,
                              stdout=stdout, start_new_session=True, cwd=cwd, pass_fds=pass_fds) as child:
            try:
                output, _ = child.communicate(input_text, timeout=timeout)
            except BaseException as error:
                # The leader may already have exited while a descendant still holds an output pipe.
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(child.pid, signal.SIGKILL)
                child.communicate()
                if not isinstance(error, subprocess.TimeoutExpired):
                    raise
                raise SetupError(f"{Path(argv[0]).name} {argv[1] if len(argv) > 1 else ''} did not finish within "
                                 f"{timeout} seconds.") from None
            result = subprocess.CompletedProcess(argv, child.returncode, output)
    if check and result.returncode:
        raise SetupError(f"{Path(str(args[0])).name} {args[1] if len(args) > 1 else ''} failed with exit code {result.returncode}.")
    return result.stdout.strip() if capture else result.returncode


def run_to_completion(*args, env=None, pass_fds=()):
    """Run a command to its end and return its exit status. Under deferred_interrupts a Ctrl-C does not stop the wait:
    the child, in setup's process group, gets the same SIGINT and runs its own cleanup, whose status alone says what
    is left."""
    with subprocess.Popen([str(arg) for arg in args], env=env, pass_fds=pass_fds) as child:
        return child.wait()


@contextlib.contextmanager
def deferred_interrupts():
    """Hold SIGINT from the apply's launch until its outcome is classified: the handler only notes each Ctrl-C in the
    list it yields, and anything to say about it is said outside the handler. The previous handler comes back on
    leaving, before the outcome is acted on."""
    interrupts = []
    previous = signal.signal(signal.SIGINT, lambda *_: interrupts.append(True))
    try:
        yield interrupts
    finally:
        try:
            signal.signal(signal.SIGINT, previous)
        except KeyboardInterrupt:
            interrupts.append(True)  # The restored handler ran before we reached the apply boundary.


# Answers ---------------------------------------------------------------------

def decimal_port(value):
    """A port given on the command line, as the host installers read one: plain decimal digits only (no sign, spaces or
    underscores), leading zeros allowed."""
    if not re.fullmatch(r"[0-9]+", value):
        raise argparse.ArgumentTypeError("use plain decimal digits")
    return int(value)


def parse_args(argv):
    # One option grammar with the host installers: an option is spelled in full, never abbreviated.
    parser = argparse.ArgumentParser(prog="subspace-setup", description="Set up a Subspace fleet on this VM.",
                                     allow_abbrev=False)
    parser.add_argument("--name", help="fleet display name, for example 'Example Fleet'")
    parser.add_argument("--slug", help="stable fleet ID; defaults to the name in lower case")
    parser.add_argument("--universe", choices=("space", "movies", "business"),
                        help="desktop fleet presentation (new fleets default to space)")
    parser.add_argument("--rear-admiral", help="the rear admiral, director or head of engineering name, for example Atlas")
    parser.add_argument("--captains", help="comma-separated captain, actor or tech lead names (new fleets default to four). Each "
                        "officer's name in lower case is its one name: IRC account and nick, Subspace API agent name "
                        "and Stargate ID, unique on the IRC server and in the API's organisation")
    parser.add_argument("--human-crew", metavar="CAPTAIN=NAME,NAME,...",
                        help="opt in one ship to human control, naming each OpenCode crew member. Adds the "
                        "captain if absent. Its captain only observes and relays. Off by default, kept on reruns")
    parser.add_argument("--crew-names", help="names for each captain's crew, in slot order (Claude-family crew, then "
                        "Codex-family), as 'CAPTAIN=NAME,NAME,...;CAPTAIN=...', for example "
                        "'Ouzel=Rigel,Deneb,Mira,Sirius'. Movies and Business generate names; Space requires them. Unique in the fleet "
                        "ignoring case, and none an officer's name. Kept on later runs")
    parser.add_argument("--admin", help="your IRC account and nickname (default admiral)")
    parser.add_argument("--admin-email", help="your sign-in email: development sign-in's, or a paired fleet's "
                        "owner, which needs a real one and is fixed once setup has provisioned the fleet (default "
                        "developer@example.com)")
    parser.add_argument("--admin-name", help="a paired fleet's owner's name, fixed once setup has provisioned the "
                        "fleet (default the part of --admin-email before the @)")
    parser.add_argument("--organisation", help="the API organisation: development sign-in's, or a paired fleet's, "
                        "fixed once setup has provisioned the fleet (default local)")
    parser.add_argument("--repositories", help="comma-separated HTTPS Git URLs that every captain checks out, "
                        "optionally as ID=URL; crew get one worktree of each. Replaces the fleet's list; "
                        "'' clears it. Private GitHub repositories need GitHub Apps first (installer README)")
    parser.add_argument("--crew-claude", type=int, help="Claude-family crew per captain (default 2; crew need a repository)")
    parser.add_argument("--crew-codex", type=int, help="Codex-family crew per captain (default 2; crew need a repository)")
    for family, model in CREW_MODEL_DEFAULTS.items():
        parser.add_argument(f"--crew-{family}-model", help=f"model of each {family.title()}-family crew member "
                            f"(new fleets default to {model}; kept on later runs; '' selects {model})")
    for role, flag, default in (("captain", "captain", runtime.OFFICER_DEFAULTS["captain"]),
                                ("rear_admiral", "rear-admiral", runtime.OFFICER_DEFAULTS["rear_admiral"])):
        who = "each captain" if role == "captain" else "the rear admiral"
        parser.add_argument(f"--{flag}-model", help=f"model of {who}, such as gpt-5.4 (default {default['model']}; "
                            "a claude-* model goes through the Claude family, any other through Codex; kept on later "
                            "runs; '' returns to the default)")
        parser.add_argument(f"--{flag}-effort", help=f"reasoning effort of {who}: {', '.join(EFFORTS)} (default "
                            f"{default['effort']} on {default['model']}, else the provider's; kept on later runs; '' "
                            "returns to the default)")
    parser.add_argument("--captain-memory", help="each captain's memory hard cap, its crew included, such as 24G: "
                        "'auto' (the default) sizes it from the VM's memory and the fleet, 'none' sets no cap. Kept on "
                        "later runs (installer README, 'Memory limits and swap')")
    parser.add_argument("--rear-admiral-memory", help="the rear admiral's memory hard cap, such as 4G, 'auto' (the "
                        "default) or 'none'. Kept on later runs")
    parser.add_argument("--swap", help="the VM's swap: 'auto' (the default: a swap file of an eighth of the VM's "
                        "memory, 2 to 16 GiB, when it has no swap), a size such as 8G, or 'none' to leave swap as it "
                        "is. Kept on later runs")
    parser.add_argument("--demo", dest="demo", action="store_true", default=None, help="seed fictional demo data")
    parser.add_argument("--no-demo", dest="demo", action="store_false")
    parser.add_argument("--irc", choices=["local", "remote"],
                        help="local runs Ergo on this VM; remote uses a shared IRC server for several fleets")
    parser.add_argument("--irc-host", help="shared IRC server's DNS name (remote mode; must match its TLS certificate)")
    parser.add_argument("--irc-port", type=decimal_port, help="shared IRC server's TLS port (default 6697)")
    parser.add_argument("--irc-ca", help="absolute path on this VM to the shared server's CA certificate (PEM)")
    parser.add_argument("--managed-shared-irc", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--irc-auth", choices=["certificate", "password"],
                        help="how officers sign in to IRC: certificate (SASL EXTERNAL, the default for new fleets) "
                        "or password (SASL PLAIN). A rerun keeps the installed mode.")
    parser.add_argument("--irc-operator", help="an IRC operator's name (OPER) with NickServ's accreg capability: setup "
                        "then registers each officer's account and binds its certificate itself (certificate sign-in)")
    parser.add_argument("--irc-operator-account", help="an IRC account the operator's connection signs in to first "
                        "(SASL PLAIN), for a server that admits only signed-in connections (Ergo's require-sasl)")
    parser.add_argument("--irc-operator-account-password-file", help="absolute path to a root-only file (mode 0600) "
                        "holding that account's password. Read for this run only; never printed or saved")
    parser.add_argument("--irc-operator-password-file", help="absolute path to a root-only file (mode 0600) holding "
                        "that operator's password. Read for this run only; never printed or saved")
    parser.add_argument("--api-url", help="use a Subspace API on another host, such as https://subspace.example.com, "
                        "instead of one on this VM: no API container or PostgreSQL here, and the officers enrol "
                        "their own keys through Stargate. Needs --api-enrolment-token-file on the first run and a "
                        "Stargate with subspaceAgents (--stargate-ref). Kept on later runs")
    parser.add_argument("--api-enrolment-token-file", help="absolute path to a root-only file (mode 0600) holding "
                        "the fleet's enrolment token (senr1.…) from that API's administrator. Never printed")
    parser.add_argument("--switch-to-hosted-api", action="store_true",
                        help="with --api-url on a VM whose API runs here: switch anyway, leaving that tracker behind")
    parser.add_argument("--vm-host", help="the name or address operators reach this VM by, recorded as the fleet's "
                        "vmHost in the Subspace API (the host installers pass the --remote host). Kept on later runs; "
                        "'' removes it")
    parser.add_argument("--no-api", dest="api", action="store_false", default=None,
                        help="skip the Subspace API and PostgreSQL on this VM")
    parser.add_argument("--agent-listener", action=argparse.BooleanOptionalAction,
                        help="use the legacy loopback agent listener; --no-agent-listener selects signed access")
    parser.add_argument("--channel-status", action=argparse.BooleanOptionalAction,
                        help="publish channel briefings on capable hosted OpenCode fleets (on by default)")
    parser.add_argument("--shared-api-target", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--local-demo", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--database-url-file", help="run the API on this VM against an existing PostgreSQL, with no "
                        "PostgreSQL container here: absolute path to a root-only file (mode 0600) holding its "
                        "postgresql://user:password@host:5432/database?sslmode=verify-full URL. Kept on later runs")
    parser.add_argument("--database-ca-file", help="absolute path on this VM to the CA certificate (PEM) of that "
                        "PostgreSQL server, when the system trust store lacks it; '' removes it")
    parser.add_argument("--migrate", action="store_true", help="apply the API's database migrations to that existing "
                        "PostgreSQL on this run (never by default; see the installer README)")
    parser.add_argument("--agentsview", action=argparse.BooleanOptionalAction, default=None,
                        help="install the AgentsView session browser (default on; remembers your choice)")
    parser.add_argument("--agentsview-database-url-file",
                        help="absolute path to a root-only file with the AgentsView PostgreSQL URL "
                        "on the IRC database server; kept on reruns, or pass '' to clear")
    parser.add_argument("--agentsview-reader-url-file",
                        help="absolute path to a root-only file with the SELECT-only AgentsView PostgreSQL URL")
    parser.add_argument("--usage-guard", action=argparse.BooleanOptionalAction, default=None,
                        help="enable Claude and Codex quota notices and crew cutoffs (default on)")
    parser.add_argument("--usage-guard-warning", action="append", default=[], metavar="[PROVIDER=]PERCENT",
                        help=f"quota warning for Claude and Codex, or one provider (default {runtime.USAGE_GUARD_DEFAULTS['warning']})")
    parser.add_argument("--usage-guard-cutoff", action="append", default=[], metavar="[PROVIDER=]PERCENT",
                        help=f"block crew starts and resumptions at this quota (default {runtime.USAGE_GUARD_DEFAULTS['cutoff']})")
    parser.add_argument("--stargate-api", choices=["auto", "on", "off"],
                        help="enable Stargate's Fleet API (default auto: when the pinned Stargate has it)")
    parser.add_argument("--mockup-previews", action=argparse.BooleanOptionalAction, default=None,
                        help="install the captain preview tool (default on; keeps the saved choice)")
    parser.add_argument("--preview-backend", choices=("caddy", "cloudflare"),
                        help="serve previews with private Caddy (default) or Cloudflare Access")
    parser.add_argument("--preview-cloudflare-credentials-file",
                        help="absolute path to the root-only Cloudflare publisher credentials JSON on the VM")
    parser.add_argument("--impeccable", action=argparse.BooleanOptionalAction, default=None,
                        help="install the Impeccable skill for captains (default on; keeps the saved choice)")
    parser.add_argument("--preview-url", help="dedicated private HTTP or HTTPS preview origin; "
                                             "'tunnel' restores the SSH default")
    parser.add_argument("--fleet-api-url", help="the HTTPS address at which a desktop reaches Stargate's Fleet API, "
                        "such as a Tailscale or Cloudflare name, recorded in the Subspace API; 'tunnel' (the default) "
                        "records the SSH tunnel's end on the desktop, http://127.0.0.1:8484")
    parser.add_argument("--stargate-repo", metavar="URL",
                        help="Stargate HTTPS Git repository (keeps the installed repository; defaults to public Stargate)")
    parser.add_argument("--stargate-ref", help="a full commit SHA to pin, or 'latest' for the public repository "
                        "(the default on a fresh public install and on subsequent upgrades until explicitly pinned)")
    parser.add_argument("--captain-peer-messages", action=argparse.BooleanOptionalAction, default=None,
                        help="Enable cross-ship messages between pinned crew-hosting captains.")
    parser.add_argument("--agent-dispatch", dest="agent_dispatch", action="store_true", default=None,
                        help="switch on Stargate's agent dispatch: " + DISPATCH_SUMMARY + " (default off; needs the API)")
    parser.add_argument("--no-agent-dispatch", dest="agent_dispatch", action="store_false")
    parser.add_argument("--incident-monitoring-config", metavar="FILE|off",
                        help="JSON array of Stargate incident watches on this VM, or off to disable")
    parser.add_argument("--incident-monitoring-secrets", metavar="FILE",
                        help="root-only JSON file of STARGATE_MONITOR_ credential environment variables")
    parser.add_argument("--assignment-requests", action=argparse.BooleanOptionalAction, default=None,
                        help="ask captains to take assigned issues when crew are ready (default on with agent dispatch)")
    parser.add_argument("--comment-reply-wake", action=argparse.BooleanOptionalAction, default=None,
                        help="wake the assigned captain on issue replies (default off; needs Fleet Audit)")
    parser.add_argument("--ready-for-agents-offers", action=argparse.BooleanOptionalAction, default=None,
                        help="offer unassigned Ready for agents issues (default on with agent dispatch)")
    parser.add_argument("--decision-outcome-dms", action=argparse.BooleanOptionalAction, default=None,
                        help="Send decision outcomes by DM when the local API and Stargate support it.")
    parser.add_argument("--fleet-audit", action=argparse.BooleanOptionalAction, default=None,
                        help="mirror officer DMs to the private fleet audit channel (default on for new local IRC installs). "
                             "On remote IRC, provision the private channel before enabling it.")
    parser.add_argument("--operator", help="Linux login that may SSH in and tunnel (default: the sudo user)")
    parser.add_argument("--access", choices=["ssh", "tailscale", "cloudflare"],
                        help="how you reach the VM; tailscale limits SSH to the tailnet, cloudflare to cloudflared")
    parser.add_argument("--ssh-from", help="comma-separated source addresses or CIDRs allowed to SSH in")
    parser.add_argument("--allow-port", help="comma-separated TCP ports to accept from private networks only, "
                        "for example 443 for an operator site in fleet.json's sites")
    parser.add_argument("--private-network", metavar="NAME,INTERFACE,ADDRESS,CLIENT-CIDR",
                        help="serve HTTPS and TLS IRC on an existing private route; remembered on reruns (or set off)")
    parser.add_argument("--accept-officer-tracker-access-loss", action="store_true",
                        help="allow private ingress to remove an existing local API's officer tracker tools, "
                        "signed enrolment and dispatch; not saved")
    parser.add_argument("--agent-egress", action="append", metavar="DESTINATION",
                        help="allow HOST:PORT or CIDR:PORT for officers (bracket IPv6). Repeat to set several; "
                        "use --agent-egress '' to clear the saved list")
    parser.add_argument("--key-vault", help="Azure Key Vault name for the generated secrets (managed identity)")
    parser.add_argument("--metadata-user", help="comma-separated Linux users, besides root and the operator, that "
                        "may reach the cloud metadata service (the agents never can)")
    parser.add_argument("--no-lockdown", dest="lockdown", action="store_false", default=None,
                        help="skip the inbound firewall and SSH hardening (not recommended; agent isolation stays)")
    parser.add_argument("--inputs", default=str(INPUTS), help=argparse.SUPPRESS)
    # The host's local demo: its loopback Headscale port, and whether it needs a desktop key and an owner invite.
    parser.add_argument("--demo-network-port", type=int, help=argparse.SUPPRESS)
    parser.add_argument("--demo-desktop-key", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--demo-owner-invite", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--dry-run", action="store_true", help="validate the inputs only, changing nothing")
    parser.add_argument("--non-interactive", action="store_true", help="never prompt; fail on missing answers")
    parser.add_argument("--initiative", help="adopt an existing initiative, by its UUID, as the fleet's, instead of "
                        "the one setup finds or creates by the fleet's name. With the API on this VM setup assigns it "
                        "to this fleet, moving it from any other; a hosted API's administrator assigns it. '' goes "
                        "back to finding one by name. Kept on later runs")
    parser.add_argument("--captain-tools", choices=["standard", "delegate"],
                        help="delegate (the default for a new fleet) leaves edits, commits and pushes to the crew and "
                        "gives captains an open shell without them; standard lets captains code. Kept on later runs; "
                        "a fleet set up before this option keeps standard")
    parser.add_argument("--captain-merge-repositories",
                        help="GitHub owner/repository names, comma-separated, where captains may squash-merge "
                        "reviewed heads. Use 'none' to turn it off. Kept on later runs")
    parser.add_argument("--workflow-repositories",
                        help="GitHub owner/repository names, comma-separated, where members' GitHub Apps may push "
                        "changes to .github/workflows. The installations need the Workflows permission. Use 'none' "
                        "to turn it off. Kept on later runs")
    parser.add_argument("--toolchains", help="the toolchains the repositories need: 'derive' (after cloning, setup "
                        "reads the repositories and proposes what they need, installing nothing until you confirm "
                        "it), 'none' (the default: Node 24 and the base tools), or tools as TOOL@VERSION, "
                        "comma-separated, such as node@22.11.0,pnpm@9.12.3,cargo:cargo-nextest@0.9.100, which "
                        "confirms them; --toolchains=-TOOL or =-TOOL@VERSION removes one. Kept on later runs")
    parser.add_argument("--system-packages", help="Debian packages the repositories need, installed with apt, "
                        "comma-separated, such as zsh,clang,libssl-dev; --system-packages=-PACKAGE takes one off the "
                        "list (it stays installed). Kept on later runs")
    parser.add_argument("--verify-toolchains", action="store_true", help="after installing, run each repository's "
                        "basic check as a crew member would and report pass or fail per repository; never stops the "
                        "install")
    return parser.parse_args(argv)


def prompt(label, default=None, interactive=True):
    if not interactive:
        return default
    suffix = f" [{default}]" if default not in (None, "") else ""
    try:
        value = input(f"{label}{suffix}: ").strip()
    except EOFError:
        value = ""
    return value or default


def yes_no(label, default, interactive):
    if not interactive:
        return default
    answer = prompt(f"{label} (y/n)", "y" if default else "n")
    return str(answer).lower().startswith("y")


def gather(args, saved, *, renaming=False):
    interactive = sys.stdin.isatty() and not args.non_interactive
    answers = dict(saved)
    fresh = new_fleet(saved)

    def pick(key, flag, label, default=None):
        if flag is not None:
            answers[key] = flag
        elif key not in answers:
            answers[key] = prompt(label, default, interactive) if interactive else default
        return answers[key]

    pick("name", args.name, "Fleet name (shown in the desktop and on IRC)")
    require(answers.get("name"), "Choose a fleet name with --name.")
    default_slug = re.sub(r"[^a-z0-9]+", "-", answers["name"].lower()).strip("-")[:20].strip("-")
    pick("slug", args.slug, "Fleet ID (lower case, never changes)", default_slug)
    universe = args.universe or saved.get("universe")
    if universe is None:
        universe = prompt("Fleet universe (space/movies/business)", "space", fresh and interactive).lower()
    require(universe in ("space", "movies", "business"), "Choose space, movies or business for the fleet universe.")
    answers["universe"] = universe
    lead, officer, worker = {
        "space": ("Rear admiral", "Captain", "Crew"),
        "movies": ("Director", "Actor", "Runner"),
        "business": ("Head of engineering", "Tech lead", "Engineer"),
    }[universe]
    suggestions = {
        "movies": ("Marlowe", "Rowan", "Vale", "Ellis", "Quinn"),
        "business": ("Morgan", "Avery", "Blair", "Casey", "Drew"),
    }.get(universe)
    if suggestions:
        tag = hashlib.sha256(answers["slug"].encode()).hexdigest()[:6]
        lead_default, *officer_defaults = (f"{name}-{tag}" for name in suggestions)
    else:
        lead_default, officer_defaults = None, []
    pick("rearAdmiral", args.rear_admiral, f"{lead}'s name", lead_default)
    require(answers.get("rearAdmiral"), f"Choose the {lead.lower()}'s name with --rear-admiral.")
    captains = args.captains if args.captains is not None else answers.get("captains")
    if captains is None:
        default = None
        if fresh:
            stem = answers["slug"]
            if len(stem) > 12:
                # Preserve a distinction between long fleet IDs sharing a prefix within the 16-character name limit.
                suffix = hashlib.sha256(stem.encode()).hexdigest()[:4]
                stem = f"{stem[:7].rstrip('-')}-{suffix}"
            default = ",".join(f"c-{stem}-{number}" for number in range(1, 5))
        captains = prompt(f"{officer} names, comma-separated", ",".join(officer_defaults) or default, interactive)
    if isinstance(captains, str):
        captains = [name.strip() for name in captains.split(",") if name.strip()]
    require(captains, f"Name at least one {officer.lower()} with --captains.")
    answers["captains"] = captains
    if "officerNames" not in answers:
        # A fleet set up before plain names keeps its fleet-prefixed accounts until 'rename-officers' changes them.
        answers["officerNames"] = "prefixed" if saved.get("slug") else "plain"
    pick("admin", args.admin, "Your IRC account name", "admiral")
    pick("adminEmail", args.admin_email, "Sign-in email (development sign-in, or the owner with pairing)",
         "developer@example.com")
    pick("organisation", args.organisation, "Sign-in organisation", "local")
    # Repositories live in fleet.json, beside hand-added private ones, so only this run's answer applies.
    if args.repositories is not None:
        answers["repositories"] = parse_repositories(args.repositories)
    elif interactive and not (INPUTS / "fleet.json").exists():
        answers["repositories"] = parse_repositories(
            prompt("Repositories every captain checks out (comma-separated HTTPS Git URLs, blank for none)", "", interactive) or "")
    repositories = answers.get("repositories")
    if repositories is None:
        repositories = (read_json(INPUTS / "fleet.json", {}) or {}).get("repositories")
    human = args.human_crew
    if human is None and fresh and repositories and yes_no("Add a human-controlled ship?", False, interactive):
        tag = hashlib.sha256(answers["slug"].encode()).hexdigest()[:6]
        require(f"liaison-{tag}" not in {ident(name, "Captain") for name in captains},
                "The suggested liaison name is taken. Use --human-crew with a unique captain name.")
        count = prompt("How many human-controlled crew (1-20)?", "1")
        require(re.fullmatch(r"[1-9]|1[0-9]|20", count), "Choose between 1 and 20 human-controlled crew.")
        names = prompt(f"Names for the {count} crew on liaison-{tag}, comma-separated") or ""
        require(len(names.split(",")) == int(count), f"Give exactly {count} crew names.")
        human = f"liaison-{tag}={names}"
    if human is not None:
        require(repositories, "Human-controlled crew need at least one repository.")
        choose_human_crew(answers, human)
    crew = answers.setdefault("crew", {})
    for family, flag in (("claude", args.crew_claude), ("codex", args.crew_codex)):
        if flag is not None:
            crew[family] = flag
        elif family not in crew:
            workers = "crew" if universe == "space" else f"{worker.lower()}s"
            crew[family] = int(prompt(f"{family.title()} {workers} per {officer.lower()}", "2", interactive) or 2)
    check_crew_counts(crew)
    named = answers.setdefault("crewNames", {})
    # A captain taken out of the roster takes its crew's saved names and IDs along; one added again names its crew
    # anew, as a new captain does.
    captain_ids = {ident(name, "Captain") for name in answers["captains"]}
    retired_ids = prune_crew(answers, captain_ids)
    if args.crew_names is not None:
        given = parse_crew_names(args.crew_names, answers)
        if human is not None:
            require(ident(human.partition("=")[0], "Captain") not in given,
                    "Name this crew once with --human-crew. Omit it from --crew-names.")
        refuse_installed_crew_ids(given)
        named.update(given)
    if universe != "space" and repositories:
        name_new_crew(answers, officer, worker, saved.get("captains", []), retired_ids)
    elif interactive and repositories:
        # Crew need a repository; ask for their names once a captain has any.
        for name in answers["captains"]:
            captain_id = ident(name, "Captain")
            slots = crew_slots(answers, captain_id)
            if slots and captain_id not in named and not crew_installed(captain_id):
                given = prompt(f"Names for {name}'s crew ({', '.join(slot_label(slot) for slot in slots)}), "
                               "comma-separated", None, interactive) or ""
                named.update(parse_crew_names(f"{name}={given}", answers))
    if args.captain_peer_messages is not None:
        answers["captainPeerMessages"] = args.captain_peer_messages
    if args.captain_tools is not None:
        answers["captainTools"] = args.captain_tools
    elif fresh:
        # A new fleet: captains with crew leave coding to them. A fleet set up before captainTools existed has no
        # answer and keeps the standard policy, which a fleet.json without captainTools means.
        policy = prompt("Captain tools: delegate (crew edit, commit and push; captains plan, review and open pull "
                        "requests) or standard (captains code too)", "delegate", interactive)
        require(policy in ("standard", "delegate"), "Choose standard or delegate for --captain-tools.")
        answers["captainTools"] = policy
    merge_repos = args.captain_merge_repositories
    if merge_repos is None and interactive and not saved and repositories and not (INPUTS / "fleet.json").exists():
        merge_repos = prompt("May captains squash-merge pull requests? Enter the GitHub owner/repository names "
                             "(comma-separated), or 'none'", "none")
    for key, value in (("captainMergeRepositories", merge_repos), ("workflowRepositories", args.workflow_repositories)):
        if value is not None:
            answers[key] = [] if value.strip() in ("", "none") else [repo.strip() for repo in value.split(",")]
    if args.toolchains in ("derive", "none"):
        answers["toolchains"] = args.toolchains
    elif args.toolchains is not None:
        # Tools listed by hand: a fleet that derives keeps deriving for repositories added later.
        if answers.get("toolchains") != "derive":
            answers["toolchains"] = "list"
    elif "toolchains" not in answers:
        if interactive and not saved and repositories:
            # The default is the documented one, none, as for unattended runs (INSTALL.md, question 21).
            choice = prompt("Toolchains the repositories need: derive (setup reads them after cloning and proposes "
                            "what they need, for you to confirm), none, or tools as TOOL@VERSION,...", "none",
                            interactive) or "none"
            if choice not in ("derive", "none"):
                args.toolchains, choice = choice, "list"
            answers["toolchains"] = choice
        else:
            # Unattended, and fleets set up before the question: no detection; Node 24 and the base tools.
            answers["toolchains"] = "none"
    if args.initiative == "":
        answers.pop("initiativeId", None)
    elif args.initiative is not None:
        require(UUID.fullmatch(args.initiative), "--initiative must be an initiative's UUID, such as "
                "00000000-0000-4000-8000-000000000001 (the desktop shows it, as does GET /api/v1/initiatives).")
        answers["initiativeId"] = args.initiative.lower()
    models = answers.setdefault("crewModels", {})
    for family, flag in (("claude", args.crew_claude_model), ("codex", args.crew_codex_model)):
        default = CREW_MODEL_DEFAULTS[family]
        if flag is not None:
            require(flag == "" or CREW_MODEL.fullmatch(flag),
                    f"--crew-{family}-model must be a model ID, such as {default}.")
            models[family] = flag or default
    officers = answers.get("officerModels")
    if officers is None:
        officers = {}
        harness = read_json(INPUTS / "fleet.json", {}).get("harness")
        chosen = isinstance(harness, dict) and harness.keys() & {"family", "model", "captain", "rearAdmiral"}
        if saved.get("slug") and not chosen:
            # Set up when every officer ran gpt-5.4: it keeps that model until the operator chooses.
            officers = {role: {"model": LEGACY_OFFICER_MODEL, "effort": ""} for role in ("captain", "rearAdmiral")}
            if args.captain_model is None or args.rear_admiral_model is None:
                say(f"this fleet was set up when officers defaulted to {LEGACY_OFFICER_MODEL}, so they keep it. To "
                    "move them to the default models (Claude, which needs a claude account in the model proxy): "
                    "subspace-setup --captain-model '' --rear-admiral-model '' (installer README, 'Officer models').")
    for role, model, effort in (("captain", args.captain_model, args.captain_effort),
                                ("rearAdmiral", args.rear_admiral_model, args.rear_admiral_effort)):
        flag = "captain" if role == "captain" else "rear-admiral"
        # '' is the fleet installer's default, even over one set in fleet.json by hand.
        choice = officers.setdefault(role, {})
        if model is not None:
            require(model == "" or OFFICER_MODEL.fullmatch(model), f"--{flag}-model must be a model ID, such as "
                    f"{runtime.OFFICER_DEFAULTS['captain']['model']}. Give the reasoning effort with --{flag}-effort.")
            # An effort belongs to its model: a new model has its default effort unless this run names one.
            choice.update(model=model, effort="")
        if effort is not None:
            require(effort == "" or effort in EFFORTS, f"--{flag}-effort must be one of {', '.join(EFFORTS)}.")
            choice["effort"] = effort
    answers["officerModels"] = officers
    # Memory: each role's hard cap and the VM's swap. auto is the fleet installer's own sizing, even over a value
    # set in fleet.json by hand; the soft limit and the swap allowance follow the hard cap (lib/memory.py).
    chosen = answers.setdefault("memory", {})
    for key, value, flag in (("captain", args.captain_memory, "--captain-memory"),
                             ("rearAdmiral", args.rear_admiral_memory, "--rear-admiral-memory"),
                             ("swap", args.swap, "--swap")):
        if value is None:
            continue
        value = value.strip() or "auto"
        check = memory.swap_setting if key == "swap" else memory.parse_size
        try:
            if value != "auto":
                check(value, flag)
        except memory.Refused as error:
            raise SetupError(f"{error} 'auto' is the installer's own sizing.") from None
        chosen[key] = value
    answers["irc"] = args.irc or answers.get("irc", "local")
    if answers["irc"] == "remote":
        host = normalise_irc_host(pick("ircHost", args.irc_host, "Shared IRC server's DNS name"))
        answers["ircHost"] = host
        if args.managed_shared_irc:
            answers["managedSharedIrc"] = True
        elif ((args.irc_host and host != normalise_irc_host(saved.get("ircHost")))
              or (args.irc_port is not None and args.irc_port != saved.get("ircPort", IRC_TLS))):
            answers.pop("managedSharedIrc", None)
        if args.irc_port is not None:
            answers["ircPort"] = args.irc_port
        answers.setdefault("ircPort", IRC_TLS)
        if args.irc_ca is not None:
            answers["ircCa"] = args.irc_ca
        if args.irc_auth:
            answers["ircAuth"] = args.irc_auth
        elif installed_irc_auth():
            # Keep how the installed fleet signs in, which the fleet installer alone may have changed since.
            answers["ircAuth"] = installed_irc_auth()
        elif "ircAuth" not in answers:
            # A remote fleet set up before certificates were the default signs in with passwords; keep it so.
            answers["ircAuth"] = "password" if saved.get("irc") == "remote" else "certificate"
    else:
        answers.pop("managedSharedIrc", None)
        answers["ircAuth"] = args.irc_auth or (
            saved.get("ircAuth", "password") if saved.get("irc") == "local" else "certificate")
        require(not (saved.get("irc") == "local" and saved.get("ircAuth", "password") != answers["ircAuth"]),
                "An installed local fleet must retain its IRC sign-in mode during setup.")
    require(not (args.irc_operator or args.irc_operator_password_file)
            or (answers["irc"] == "remote" and answers.get("ircAuth") == "certificate"),
            "--irc-operator is for certificate sign-in on a remote IRC server (--irc remote --irc-auth certificate).")
    require(bool(args.irc_operator) == bool(args.irc_operator_password_file),
            "Pass --irc-operator and --irc-operator-password-file together.")
    require(bool(args.irc_operator_account) == bool(args.irc_operator_account_password_file),
            "Pass --irc-operator-account and --irc-operator-account-password-file together.")
    require(not args.irc_operator_account or args.irc_operator,
            "--irc-operator-account is the account the operator's connection signs in to: pass --irc-operator too.")
    hosted_api(args, answers, saved)
    if args.shared_api_target:
        require(not answers.get("apiUrl"), "--api-target cannot replace an explicit or saved hosted API (--api-url).")
        hostname = answers.get("ircHost")
        require(answers["irc"] == "remote" and hostname and not loopback_irc_host(hostname),
                "--api-target needs remote IRC: use --irc-server NAME or --irc remote --irc-host HOST.")
        args.api = False
    if args.vm_host == "":
        answers.pop("vmHost", None)
    elif args.vm_host is not None:
        try:
            answers["vmHost"] = runtime.host(args.vm_host.strip().lower(), "VM host")
        except runtime.Invalid:
            raise SetupError("--vm-host must be a DNS name or an IP address, such as fleet.example.com.") from None
    if answers.get("apiUrl"):
        answers["api"] = False  # The hosted API replaces one on this VM.
    elif args.api is not None:
        answers["api"] = args.api
    elif args.database_url_file and answers.get("api") is False:
        # A fleet set up with --no-api: asking for an existing PostgreSQL asks for the API that uses it.
        answers["api"] = True
    answers.setdefault("api", True)
    require(args.agent_listener is not True or answers["api"],
            "--agent-listener requires a Subspace API on this VM.")
    answers["agentListener"] = args.agent_listener
    # An existing PostgreSQL for the API: the file's path is kept, never the URL. --migrate is for this run only.
    require(not (args.database_url_file and args.api is False),
            "--database-url-file runs the API on this VM, which --no-api leaves out. Pass one or the other.")
    if args.database_url_file == "":
        # The API's tracker is in that server; a PostgreSQL on this VM would start empty, and the API image's
        # automatic migration would run against whatever DATABASE_URL api.env still names.
        require(not answers.get("databaseUrlFile"),
                f"This VM's API keeps its tracker in the existing PostgreSQL named in {answers.get('databaseUrlFile')}, "
                "and setup has no way back to a PostgreSQL on this VM. Keep --database-url-file, or restore a dump "
                "of that database on a fresh VM (installer README, 'An existing PostgreSQL').")
        answers.pop("databaseUrlFile", None)
    elif args.database_url_file is not None:
        answers["databaseUrlFile"] = args.database_url_file
    if args.database_ca_file == "":
        answers.pop("databaseCaFile", None)
    elif args.database_ca_file is not None:
        answers["databaseCaFile"] = args.database_ca_file
    require(not args.migrate or (answers.get("databaseUrlFile") and answers["api"]),
            "--migrate is for an existing PostgreSQL (--database-url-file): the API migrates its own PostgreSQL "
            "on this VM itself.")
    if args.private_network is not None:
        network = private_network.Network.parse(args.private_network)
        answers["privateNetwork"] = network.choice if network else "off"
    unpaired = ("it was not set up for it on its first run" if not fresh else "it is the local demo" if args.local_demo
                else pairing_setup.not_paired(answers, private_network.Network.parse(answers.get("privateNetwork")),
                                              external_database(answers), lambda: api_settings(api_assignments())))
    if unpaired is None:
        # Recorded once, so a fleet moved to pairing by hand later is not provisioned a second time, elsewhere.
        answers["signIn"] = "pairing"
    if answers.get("signIn") == "pairing":
        # Saved only when given or typed: otherwise pairing_setup.owner derives it from the address, corrected or not.
        default = answers["adminEmail"].partition("@")[0]
        if args.admin_name is not None:
            answers["adminName"] = args.admin_name
        elif fresh and interactive and (name := prompt("The owner's name, shown in Subspace", default)) != default:
            answers["adminName"] = name
        require(not (refusal := pairing_setup.owner_refusal(answers, saved.get("provisioned"))), refusal)
        require(not external_database(answers), f"This fleet is set up for workstation pairing, but "
                f"{pairing_setup.EXTERNAL_DATABASE}.")
        require(not args.demo, "Demo data needs development sign-in, which a fleet set up for workstation pairing "
                "has none of: leave out --demo.")
        answers["demo"] = False
    elif args.admin_name is not None:
        raise SetupError("--admin-name names the owner of a fleet set up for workstation pairing, which setup does "
                         f"not set this one up for: {unpaired}.")
    if answers.get("databaseUrlFile") and args.demo is None:
        answers["demo"] = False  # Fictional data never goes into a database the installer did not create.
    if args.demo is not None:
        answers["demo"] = args.demo
    elif args.local_demo:
        answers["demo"] = True
    elif "demo" not in answers:
        answers["demo"] = yes_no("Seed fictional demo data so you can look around straight away?", True, interactive)
    if args.local_demo:
        require(fresh or answers.get("localDemo"), "Use a new --target for the local demo.")
        require(answers["api"] and not answers.get("apiUrl") and not answers.get("databaseUrlFile")
                and answers["irc"] == "local" and answers.get("ircAuth") == "certificate"
                and answers["demo"] and args.agent_listener is not True,
                "The local demo requires its own API, database and TLS IRC with signed agent access.")
        answers["localDemo"] = True
    elif answers.get("localDemo"):
        raise SetupError("Rerun this local demo through the workstation's install.sh --local-demo.")
    if args.agent_dispatch is not None:
        answers["agentDispatch"] = args.agent_dispatch
    elif "agentDispatch" not in answers:
        # Off unless asked: an unattended run never switches it on.
        answers["agentDispatch"] = yes_no(f"Switch on agent dispatch? ({DISPATCH_SUMMARY[0].upper()}"
                                          f"{DISPATCH_SUMMARY[1:]}.)", False, interactive)
    inputs_fleet = read_json(INPUTS / "fleet.json", {}) or {}
    selected = args.incident_monitoring_config
    if selected is None and "incidentMonitoring" not in answers and "incidentMonitoring" not in inputs_fleet:
        if yes_no("Set up Sentry, Application Insights, Supabase, Datadog or a custom monitoring provider?", False, interactive):
            selected = prompt("Path to the monitoring watches JSON file on this VM", interactive=interactive)
            require(selected, "Supply the monitoring JSON file with --incident-monitoring-config.")
        else:
            answers["incidentMonitoring"] = []
    if selected == "off":
        answers["incidentMonitoring"] = []
    elif selected:
        try:
            answers["incidentMonitoring"] = read_json(selected)
        except (OSError, ValueError):
            raise SetupError("Cannot read the incident monitoring JSON file.") from None
        require(isinstance(answers["incidentMonitoring"], list), "The monitoring JSON file must contain an array of watches.")
    elif "incidentMonitoring" not in answers and "incidentMonitoring" in inputs_fleet:
        answers["incidentMonitoring"] = inputs_fleet["incidentMonitoring"]
    if args.incident_monitoring_secrets:
        answers["incidentMonitoringSecrets"] = args.incident_monitoring_secrets
    elif selected and selected != "off" and interactive and not answers.get("incidentMonitoringSecrets"):
        if path := prompt("Path to the root-only monitoring credentials JSON file on this VM", interactive=interactive):
            answers["incidentMonitoringSecrets"] = path
    if args.fleet_audit is not None:
        answers["fleetAudit"] = args.fleet_audit
    elif answers.get("fleetAudit") is True and answers["irc"] == "remote" and not same_remote_irc(answers, saved, inputs_fleet):
        answers.pop("fleetAudit")
        say("Fleet Audit is off on the new IRC server. Provision its private channel before enabling it.")
    installed_dispatch = inputs_fleet.get("agentDispatch")
    for key, flag in (("assignmentRequests", args.assignment_requests),
                      ("commentReplyWake", args.comment_reply_wake),
                      ("readyOffers", args.ready_for_agents_offers)):
        if flag is not None:
            answers[key] = flag
        elif isinstance(installed_dispatch, dict) and key in installed_dispatch:
            answers[key] = installed_dispatch[key]
    if args.channel_status is not None:
        answers["channelStatus"] = args.channel_status
    installed_view = inputs_fleet.get("agentsview", {})
    if args.agentsview is not None:
        answers["agentsview"] = args.agentsview
    elif "enabled" in installed_view:
        answers["agentsview"] = installed_view["enabled"]
    elif "agentsview" not in answers:
        answers["agentsview"] = yes_no("Install the AgentsView session browser (recommended)?", True, interactive)
    if args.agentsview_database_url_file == "":
        answers.pop("agentsviewDatabaseUrlFile", None)
        answers.pop("agentsviewReaderUrlFile", None)
    elif args.agentsview_database_url_file is not None:
        answers["agentsviewDatabaseUrlFile"] = args.agentsview_database_url_file
    if args.agentsview_reader_url_file is not None:
        answers["agentsviewReaderUrlFile"] = args.agentsview_reader_url_file
    preview = {**inputs_fleet.get("mockupPreviews", {}), **answers.get("mockupPreviews", {})}
    if args.mockup_previews is not None:
        preview["enabled"] = args.mockup_previews
    if args.preview_backend is not None:
        preview["backend"] = args.preview_backend
    if args.preview_cloudflare_credentials_file is not None:
        preview["cloudflareCredentialsFile"] = args.preview_cloudflare_credentials_file
    if args.preview_url == "tunnel":
        preview["url"] = None
    elif args.preview_url is not None:
        try:
            preview["url"] = mockups.origin(args.preview_url)
        except fleet_records.Refused as error:
            raise SetupError(str(error)) from None
    answers["mockupPreviews"] = preview
    if args.impeccable is not None:
        answers["impeccable"] = args.impeccable
    elif "impeccable" not in answers:
        answers["impeccable"] = inputs_fleet.get("impeccable", True)
    previous_dms = installed_dispatch.get("decisionOutcomeDms") if isinstance(installed_dispatch, dict) else None
    if args.decision_outcome_dms is not None:
        answers["decisionOutcomeMode"] = "on" if args.decision_outcome_dms else "off"
    elif previous_dms is False:
        answers["decisionOutcomeMode"] = "off"
    elif "decisionOutcomeMode" not in answers:
        answers["decisionOutcomeMode"] = (
            "on" if previous_dms is True else "auto" if fresh else "off"
        )
    if (args.decision_outcome_dms is None and answers["decisionOutcomeMode"] == "on"
            and answers["irc"] == "remote" and not same_remote_irc(answers, saved, inputs_fleet)):
        answers["decisionOutcomeMode"] = "off"
        say("Decision outcome DMs are off on the new IRC connection. Confirm it supports delivery, then "
            "run setup with --decision-outcome-dms to opt in.")
    answers["usageGuard"] = usage_guard_answers(args, answers)
    answers["stargateApi"] = args.stargate_api or answers.get("stargateApi", "auto")
    if args.fleet_api_url == "tunnel":
        answers.pop("fleetApiUrl", None)
    elif args.fleet_api_url is not None:
        answers["fleetApiUrl"] = args.fleet_api_url
    # An explicit ref pins a fleet. A resolvedRef records the last install and follows latest on the next one.
    prior_fleet = prefer_installed_fleet(inputs_fleet)
    legacy_ref = answers.pop("stargateRef", None)
    prior_source = prior_fleet.get("stargate", {}) if prior_fleet else answers.get("stargate", {"ref": legacy_ref})
    # Keep the request in the answers even after this run has selected an immutable commit.
    answers["stargateRequest"] = stargate_request(args.stargate_repo, args.stargate_ref, prior_source)
    answers["stargate"] = answers["stargateRequest"].saved()
    if renaming and answers["stargateRequest"].ref is None and "resolvedRef" in prior_source:
        # A rename checks and reapplies the installed revision. Preserve "latest" for the next normal upgrade.
        answers["stargateRequest"] = stargate_request(None, prior_source["resolvedRef"], prior_source)
    answers["operator"] = args.operator or answers.get("operator") or os.environ.get("SUDO_USER") or ""
    answers["access"] = args.access or answers.get("access", "ssh")
    if args.ssh_from is not None:
        answers["sshFrom"] = [value.strip() for value in args.ssh_from.split(",") if value.strip()]
    answers.setdefault("sshFrom", [])
    if args.allow_port is not None:
        answers["allowPorts"] = [value.strip() for value in args.allow_port.split(",") if value.strip()]
    answers.setdefault("allowPorts", [])
    if args.agent_egress is not None:
        answers["agentEgress"] = list(dict.fromkeys(value for value in args.agent_egress if value))
    if args.key_vault is not None:
        answers["keyVault"] = args.key_vault
    if args.metadata_user is not None:
        answers["metadataUsers"] = [value.strip() for value in args.metadata_user.split(",") if value.strip()]
    answers.setdefault("metadataUsers", [])
    if args.lockdown is not None:
        answers["lockdown"] = args.lockdown
    answers.setdefault("lockdown", True)
    return answers


def check_crew_counts(crew):
    for family, count in crew.items():
        require(isinstance(count, int) and 0 <= count <= 10, f"{family} crew must be between 0 and 10 per captain.")


def choose_human_crew(answers, value):
    """Reserve a named crew for people. Never recreate installed slots under different identities."""
    captain, _, names = value.partition("=")
    captain = captain.strip()
    listed = [name.strip() for name in names.split(",")]
    require(captain and all(listed) and len(listed) <= 20,
            "--human-crew takes CAPTAIN=NAME,NAME,... with 1 to 20 names.")
    captain_id = ident(captain, "Captain")
    if captain_id not in {ident(name, "Captain") for name in answers["captains"]}:
        answers["captains"] = [*answers["captains"], captain]
    existing = installed_crew(captain_id)
    if existing:
        require(len(existing) == len(listed), "--human-crew must name every installed slot in order.")
        require(listed == [name for _, name in existing.values()],
                "Keep installed crew names in slot order. Use rename-officers --crew-names to rename them.")
        answers.setdefault("crewIds", {})[captain_id] = {slot: pair[0] for slot, pair in existing.items()}
        counts = {family: sum(slot.startswith(family + "-") for slot in existing) for family in ("claude", "codex")}
    else:
        counts = {"claude": max(len(listed) - 10, 0), "codex": min(len(listed), 10)}
    answers.setdefault("crewOverrides", {})[captain_id] = {"counts": counts, "humanControlled": True}
    answers.setdefault("crewNames", {})[captain_id] = dict(zip(slots_for_counts(counts), listed, strict=True))


def crew_slots(answers, captain_id):
    overrides = answers.get("crewOverrides", {}).get(captain_id, {})
    return slots_for_counts(overrides.get("counts", answers.get("crew", {})))


def slots_for_counts(counts):
    """Crew slots in order, Claude-family first: claude-1, claude-2, codex-1, ..."""
    return [f"{family}-{slot}" for family in ("claude", "codex")
            for slot in range(1, int(counts.get(family, 0) or 0) + 1)]


def prune_crew(answers, captains):
    retired_ids = set()
    overrides = answers.get("crewOverrides", {})
    for captain in overrides.keys() - captains:
        del overrides[captain]
    for key in ("crewNames", "crewIds"):
        entries = answers.get(key) or {}
        for captain in entries.keys() - captains:
            retired_ids.update(runtime.crew_id(value) for value in entries.pop(captain).values())
    return retired_ids


def name_new_crew(answers, officer, worker, previous_captains, retired_ids):
    """Allocate fleet-unique names to new slots while keeping every existing identity."""
    captains = [ident(name, officer) for name in answers["captains"]]
    previous = {ident(name, officer) for name in previous_captains}
    installed = {captain: installed_crew(captain) or {} for captain in previous.union(captains)}
    named = answers["crewNames"]
    occupied = {runtime.crew_id(name) for name in [answers["rearAdmiral"], *answers["captains"]]}
    occupied.update(retired_ids)
    occupied.update(runtime.crew_id(name) for names in named.values() for name in names.values())
    for crew in installed.values():
        for agent_id, name in crew.values():
            occupied.update((agent_id, runtime.crew_id(name)))
    counters = {"claude": 0, "codex": 0}
    for captain in captains:
        names = named.setdefault(captain, {})
        for slot in crew_slots(answers, captain):
            if slot in names or slot in installed[captain]:
                continue
            family = slot.split("-", 1)[0]
            while True:
                counters[family] += 1
                name = f"{family.title()}-{worker}-{counters[family]}"
                agent_id = runtime.crew_id(name)
                if agent_id not in occupied:
                    names[slot] = name
                    occupied.add(agent_id)
                    break


def slot_label(slot):
    family, _, number = slot.partition("-")
    return f"{family.title()} {number}"


def parse_crew_names(value, answers):
    """--crew-names 'CAPTAIN=NAME,NAME,...;CAPTAIN=...' as {captain ID: {slot: name}}, names in slot order."""
    result = {}
    for part in (item.strip() for item in value.split(";")):
        if not part:
            continue
        captain, equals, names = part.partition("=")
        require(equals and captain.strip(), f"--crew-names takes CAPTAIN=NAME,NAME,... for each captain, separated by "
                f"semicolons, not {part!r}.")
        captain_id = ident(captain, "Captain")
        require(captain_id in [ident(name, "Captain") for name in answers["captains"]],
                f"--crew-names names {captain.strip()}, which is not one of the captains.")
        slots = crew_slots(answers, captain_id)
        listed = [name.strip() for name in names.split(",") if name.strip()]
        require(len(listed) == len(slots), f"--crew-names gives {captain.strip()} {len(listed)} crew names for "
                f"{len(slots)} crew ({', '.join(slot_label(slot) for slot in slots)}): name each one, in that order.")
        result[captain_id] = dict(zip(slots, listed, strict=True))
    return result


def crew_installed(captain_id):
    """Whether this captain's crew are installed: the fleet's inputs have the captain and repositories, so its crew
    exist (with names or slot names) and keep them; a captain without crew yet names them when they first come."""
    config = read_json(INPUTS / "fleet.json", {}) or {}
    return bool(config.get("repositories")) and any(
        isinstance(person, dict) and person.get("id") == captain_id for person in config.get("captains", []))


def installed_crew(captain_id):
    """An installed captain's crew by slot as (ID, name), from the fleet's inputs, or None for a captain whose crew
    are not installed: the ID Stargate keeps each one's sessions, worktrees and queued tasks under, from crewIds,
    else its name's; the name from crewNames, else the slot's own name, 'Claude 1'."""
    if not crew_installed(captain_id):
        return None
    config = read_json(INPUTS / "fleet.json", {}) or {}
    person = next(person for person in config["captains"] if isinstance(person, dict) and person.get("id") == captain_id)
    counts = {}
    for family in ("claude", "codex"):
        team = {**((config.get("crew") or {}).get(family) or {}), **((person.get("crew") or {}).get(family) or {})}
        counts[family] = team.get("count", 2)  # The fleet installer's default.
    names, ids = person.get("crewNames") or {}, person.get("crewIds") or {}
    crew = {}
    for slot in slots_for_counts(counts):
        name = names.get(slot, slot_label(slot))
        crew[slot] = (ids.get(slot) or runtime.crew_id(name), name)
    return crew


def refuse_installed_crew_ids(named):
    """Refuse --crew-names that would give an installed crew member another ID, before anything is saved: its
    sessions, worktrees and queued tasks are kept under its ID, and a captain whose session is pinned refuses any
    change on every later run. rename-officers --crew-names names them and keeps their IDs; the name a crew member
    has is accepted again, also when it keeps another ID under it (crewIds)."""
    changed = []
    for captain_id, names in named.items():
        installed = installed_crew(captain_id) or {}
        changed += [f"{captain_id}'s {slot_label(slot)} ({installed[slot][0]} would become {runtime.crew_id(name)})"
                    for slot, name in names.items() if slot in installed
                    and runtime.crew_id(name) not in (installed[slot][0], runtime.crew_id(installed[slot][1]))]
    require(not changed, f"--crew-names would give installed crew new IDs: {'; '.join(changed)}. Stargate keeps a crew "
            "member's sessions, worktrees and queued tasks under its ID, so setup never changes an installed one. "
            "Name an installed fleet's crew with 'sudo subspace-setup rename-officers --crew-names ...', which keeps "
            "their IDs (installer README, 'Crew names'), or give these captains their installed names. Nothing was "
            "changed.")


def parse_repositories(value):
    """'URL' or 'ID=URL' items as [ID, URL, named]. The ID defaults to the repository's name."""
    rows = []
    for item in (part.strip() for part in value.split(",")):
        if not item:
            continue
        named = re.fullmatch(r"([a-z][a-z0-9_-]{0,39})=(.+)", item)
        url = named.group(2) if named else item
        try:
            path = urlsplit(url).path
        except ValueError:
            path = ""
        name = named.group(1) if named else re.sub(
            r"[^a-z0-9_-]+", "-", path.rstrip("/").rpartition("/")[2].removesuffix(".git").lower()).strip("-")
        rows.append([name, url, bool(named)])
    return rows


def check_repositories(rows):
    for index, (name, url, _named) in enumerate(rows, 1):
        try:
            parts = urlsplit(url)
            host = parts.hostname
        except ValueError:
            parts, host = None, None
        # Name a rejected item by position and host only: the URL may carry credentials.
        require(parts and parts.scheme == "https" and host and parts.path.strip("/") and not parts.username
                and not parts.password and not parts.query and not parts.fragment,
                f"Repository {index} ({host or 'no host'}) needs an HTTPS Git URL without credentials, "
                "a query or a fragment.")
        require(REPO_ID.fullmatch(name) and name != "default",
                f"Give repository {url} an ID that starts with a letter, as ID=URL (for example web={url}).")
    require(len({row[0] for row in rows}) == len(rows) and len({row[1] for row in rows}) == len(rows),
            "Repository IDs and URLs must be unique.")
    require(len(rows) <= MAX_REPOSITORIES, f"Use at most {MAX_REPOSITORIES} repositories, the crew limit.")


def check_answers(answers):
    require(1 <= len(answers["name"]) <= 100, "The fleet name must be 1 to 100 characters.")
    require(SLUG.fullmatch(answers["slug"]), "The fleet ID must be at most 20 lower-case letters, digits or hyphens.")
    rear = ident(answers["rearAdmiral"], "Rear admiral")
    ids = [rear] + [ident(name, "Captain") for name in answers["captains"]]
    names = [answers["rearAdmiral"], *answers["captains"]]
    for index, agent in enumerate(ids):
        for other in range(index):
            require(ids[other] != agent,
                    f"{names[other]} and {names[index]} differ only by case or punctuation, but each officer's name is "
                    "its IRC account and its agent name in the Subspace API, which compare names without case. Give "
                    "the rear admiral and every captain a distinct name." if names[other] != names[index] else
                    "The rear admiral and captains need distinct names.")
    require(len(answers["captains"]) <= 12, "Use at most 12 captains.")
    admin = answers["admin"]
    require(ACCOUNT.fullmatch(admin) and admin not in RESERVED and not admin.startswith("guest-"),
            "Choose an IRC account of lower-case letters, digits or hyphens that starts with a letter, such as 'admiral'.")
    plain = answers.get("officerNames") == "plain"
    agent_accounts = [officer_account(answers, agent) for agent in ids]
    require(admin not in ids and admin not in agent_accounts
            and not any(admin.startswith(f"{account}-") for account in agent_accounts[1:] if not plain),
            "Your IRC account must differ from the agents' names and accounts.")
    for agent in ids:
        # With plain names an officer's ID is its IRC account and API username, which these may not be.
        require(not plain or agent not in RESERVED | {"guest"} and not agent.startswith("guest-"),
                f"{agent} is a name the IRC server, the Subspace API or the installer keeps for itself. Choose "
                "another name for that officer.")
        require(len(officer_account(answers, agent)) <= standard_channels.MAX_ACCOUNT,
                f"'{officer_account(answers, agent)}' is too long for its IRC account. Use a shorter fleet ID or name.")
    trouble = standard_channels.problem(answers["slug"], ids[1:], plain)
    require(trouble is None, trouble)
    require(EMAIL.fullmatch(answers["adminEmail"]), "Use a valid sign-in email address.")
    if answers["irc"] == "remote":
        host = answers.get("ircHost") or ""
        require(re.fullmatch(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?", host.lower()) and "." in host,
                "Remote IRC needs the shared server's DNS name with --irc-host, matching its TLS certificate.")
        require(isinstance(answers["ircPort"], int) and 1 <= answers["ircPort"] <= 65535, "Invalid --irc-port.")
        if answers.get("ircCa"):
            require(Path(answers["ircCa"]).is_absolute() and Path(answers["ircCa"]).is_file(),
                    "--irc-ca must be an absolute path to a PEM file on this VM.")
    require(ORG.fullmatch(answers["organisation"]), "The organisation must be lower-case letters, digits or hyphens.")
    check_crew_counts(answers["crew"])
    check_repositories(answers.get("repositories", []))
    if answers.get("fleetApiUrl"):
        try:
            answers["fleetApiUrl"] = fleet_records.fleet_api_url(answers["fleetApiUrl"], "--fleet-api-url")
        except fleet_records.Refused as error:
            raise SetupError(str(error)) from None
        require(answers["stargateApi"] != "off",
                "--fleet-api-url is the address of Stargate's Fleet API, which --stargate-api off turns off. Pass "
                "--fleet-api-url tunnel, or switch the Fleet API on.")
    require(isinstance(answers.get("agentDispatch", False), bool), "Agent dispatch is on or off.")
    require(answers["decisionOutcomeMode"] in ("auto", "on", "off"), "Invalid saved decision outcome DM setting.")
    require(not answers.get("agentDispatch") or answers["api"] or answers.get("apiUrl"),
            "Agent dispatch needs the API on this VM or a hosted API URL: drop --no-api, configure --api-url, or pass "
            "--no-agent-dispatch.")
    require(answers["operator"] and answers["operator"] != "root",
            "Run setup with sudo from your own login, or pass --operator with the Linux user that SSHes in.")
    try:
        pwd.getpwnam(answers["operator"])
    except KeyError:
        raise SetupError(f"The operator login {answers['operator']} does not exist on this VM.") from None
    for source in answers["sshFrom"]:
        require(CIDR.fullmatch(source), f"Invalid --ssh-from address {source}.")
    for value in answers["allowPorts"]:
        require(str(value).isdigit() and 1 <= int(value) <= 65535 and int(value) != 22,
                f"Invalid --allow-port {value}.")
    try:
        runtime.agent_egress(answers.get("agentEgress", []))
    except runtime.Invalid as error:
        raise SetupError(f"--agent-egress: {error}") from None
    if answers.get("keyVault"):
        require(VAULT.fullmatch(answers["keyVault"]), "Invalid Key Vault name.")
    for user in answers.get("metadataUsers", []):
        require(LINUX_USER.fullmatch(user) and user != "root", f"Invalid --metadata-user {user}.")
        require(not user.startswith("ss-") or user == runtime.GATEWAY,
                f"--metadata-user {user} is a fleet agent's account; agents never reach cloud metadata.")
    for name in [answers["name"], *answers["captains"], answers["rearAdmiral"]]:
        require("\n" not in name and len(name) <= 100, "Names must be single lines of at most 100 characters.")
    # The API keeps each captain's name as its ship's name, and with fleet-prefixed names the rear admiral's as its
    # agent name; with plain names every officer's agent name is its ID.
    require(plain or fleet_records.AGENT_NAME.fullmatch(answers["rearAdmiral"]),
            "The rear admiral's name is also its agent name in the Subspace API: use letters, digits and hyphens, "
            "at most 64, such as Atlas.")
    require(all(len(name) <= 64 for name in answers["captains"]), "Ship names must be at most 64 characters.")
    require(not answers.get("databaseCaFile") or answers.get("databaseUrlFile"),
            "--database-ca-file is the CA of an existing PostgreSQL: pass --database-url-file too.")
    if answers.get("agentsviewDatabaseUrlFile") or answers.get("agentsviewReaderUrlFile"):
        agentsview_external_urls(answers)
    if external_database(answers):
        database_url(answers["databaseUrlFile"])
        require(not answers["demo"], "Demo data is fictional and never goes into a database the installer did not "
                "create: drop --demo with --database-url-file.")
        if answers.get("databaseCaFile"):
            database_ca(answers["databaseCaFile"])
    check_crew_answers(answers, ids)
    return rear, ids[1:]


def officer_account(answers, agent_id):
    """An officer's IRC account: its ID with plain names, else <slug>-<ID> as setup named them before."""
    return agent_id if answers.get("officerNames") == "plain" else f"{answers['slug']}-{agent_id}"


def check_crew_answers(answers, ids):
    """Crew names from --crew-names: as the fleet installer takes them (runtime.crew_roster), unique in the fleet
    ignoring case, none an officer's name, and one for every crew member of a captain not yet installed."""
    officers = {runtime.crew_id(value) for value in [*ids, answers["rearAdmiral"], *answers["captains"]]}
    seen = {}
    rosters = {captain: crew_slots(answers, captain) for captain in ids[1:]}
    # Only the enabled slots: names saved for crew a later run no longer has stay unused (roster() passes none).
    named = {captain_id: {slot: name for slot, name in names.items() if slot in rosters.get(captain_id, ())}
             for captain_id, names in (answers.get("crewNames") or {}).items()}
    for captain_id, names in named.items():
        require(captain_id in ids[1:], f"Crew names are given for {captain_id}, which is not one of the captains.")
        for slot, name in names.items():
            require(isinstance(name, str) and re.fullmatch(r"[A-Za-z0-9 _-]{1,64}", name.strip())
                    and re.fullmatch(runtime.CREW_ID, runtime.crew_id(name)),
                    f"Crew name {name!r} for {captain_id}: use ASCII letters, digits, spaces, hyphens and "
                    "underscores, which shorten to an ID of at most 32 characters.")
            key = runtime.crew_id(name)
            require(key not in officers, f"Crew name {name} for {captain_id} is an officer's name. Crew names are "
                    "unique in the fleet and differ from the officers' names.")
            require(key not in seen, f"Crew names {seen.get(key)} and {captain_id}'s {name} are the same, ignoring "
                    "case. Give each crew member in the fleet its own name.")
            seen[key] = f"{captain_id}'s {name}"
    repositories = answers.get("repositories")
    if repositories is None:
        repositories = (read_json(INPUTS / "fleet.json", {}) or {}).get("repositories") or []
    for captain, override in answers.get("crewOverrides", {}).items():
        check_crew_counts(override["counts"])
        if override.get("humanControlled"):
            require(repositories and named.get(captain) and named[captain].keys() == set(rosters[captain]),
                    f"Human-controlled crew for {captain} need a repository and a name for every slot.")
    if not repositories:
        return
    missing = {}
    for captain, slots in rosters.items():
        if set(named.get(captain, {})) != set(slots) and not crew_installed(captain):
            missing.setdefault(tuple(slots), []).append(captain)
    if missing:
        raise SetupError(" ".join(
            f"Name every crew member of {', '.join(captains)}: pass --crew-names with "
            f"{len(slots)} names per captain, in slot order ({', '.join(slot_label(slot) for slot in slots)}), "
            "such as 'Ouzel=Rigel,Deneb,Mira,Sirius' (INSTALL.md, question 3). Crew names are unique in the fleet."
            for slots, captains in missing.items()))


# Secrets ---------------------------------------------------------------------

class KeyVault:
    """Minimal Key Vault client using the VM's managed identity (IMDS)."""

    def __init__(self, name):
        self.base = f"https://{name}.vault.azure.net/secrets/"
        request = Request(
            "http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource="
            + quote("https://vault.azure.net", safe=""),
            headers={"Metadata": "true"},
        )
        try:
            with urlopen(request, timeout=10) as response:
                self.token = json.load(response)["access_token"]
        except (URLError, OSError, KeyError, ValueError):
            raise SetupError("Could not get a managed identity token. Give the VM a managed identity "
                             "with get and set permissions on the Key Vault's secrets.") from None

    def _call(self, method, name, body=None):
        data = None if body is None else json.dumps(body).encode()
        request = Request(f"{self.base}{name}?api-version=7.4", data=data, method=method, headers={
            "Authorization": f"Bearer {self.token}", "Content-Type": "application/json"})
        try:
            with urlopen(request, timeout=20) as response:
                return json.load(response)
        except HTTPError as error:
            error.close()
            if error.code == 404 and method == "GET":
                return None
            raise SetupError(f"Key Vault returned HTTP {error.code} for secret {name}.") from None
        except (URLError, OSError, ValueError):
            raise SetupError(f"Could not reach Key Vault for secret {name}.") from None

    def get(self, name):
        value = self._call("GET", name)
        return value["value"] if value else None

    def set(self, name, value):
        self._call("PUT", name, {"value": value, "contentType": "subspace-fleet"})


class Secrets:
    """Every generated credential, kept in /root/fleet and optionally Key Vault."""

    @property
    def path(self):
        """In the inputs setup works on now: a run's copy, then, once published, the live ones."""
        return INPUTS / "generated-secrets.json"

    def __init__(self, slug, vault, defer=False):
        self.values = read_json(self.path, {})
        self.slug = slug
        self.vault = KeyVault(vault) if vault else None
        # With defer, a value new to Key Vault is kept here until flush(): a run refused first writes none there.
        self.pending = {} if defer else None

    def get(self, key, make):
        if key in self.values:
            return self.values[key]
        name = f"subspace-{self.slug}-{key}"
        value = self.vault.get(name) if self.vault else None
        if value is None:
            value = make()
            if self.vault and self.pending is not None:
                self.pending[name] = value
            elif self.vault:
                self.vault.set(name, value)
        self.values[key] = value
        write_json(self.path, self.values)
        return value

    def flush(self):
        """Write the values new to Key Vault there, before the run publishes its inputs: a run stopped after this
        reads them back from Key Vault."""
        for name, value in (self.pending or {}).items():
            self.vault.set(name, value)
        self.pending = None

    def password(self, key):
        return self.get(key, lambda: secrets.token_hex(24))


# Fleet config ----------------------------------------------------------------

def roster(answers, rear, captains):
    """The rear admiral and captains: the only fleet members with Linux users and IRC accounts.

    Crew run as their captain through Stargate's crew plugin and have no IRC account.
    """
    # With plain names (new fleets) an officer's ID is its one name; a fleet set up before them keeps accounts that
    # carry the fleet ID until 'rename-officers' changes them.
    members = [{"id": rear, "name": answers["rearAdmiral"], "account": officer_account(answers, rear)}]
    for captain_id, name in zip(captains, answers["captains"], strict=True):
        person = {"id": captain_id, "name": name, "account": officer_account(answers, captain_id)}
        slots = set(crew_slots(answers, captain_id))
        if override := answers.get("crewOverrides", {}).get(captain_id):
            person["humanControlled"] = override["humanControlled"]
            person["crew"] = {family: {"count": count} for family, count in override["counts"].items()}
        # Names and IDs for the crew slots this run has: a slot taken away keeps its saved name for later.
        for key in ("crewNames", "crewIds"):
            given = {slot: value for slot, value in ((answers.get(key) or {}).get(captain_id) or {}).items()
                     if slot in slots}
            if given:
                person[key] = given
        members.append(person)
    # A renamed fleet's officers keep the account subjects the API bound their records to (rename-officers).
    for person in members:
        subject = ((answers.get("officerRename") or {}).get("subjects") or {}).get(person["id"])
        if subject:
            person["serviceTokenClientId"] = subject
    return members


def save_answers(answers):
    # Officer repositories and GitHub policy live in fleet.json. The listener setting lives in api.env.
    serial = {key: value for key, value in answers.items()
                                        if key not in {"repositories", "captainMergeRepositories", "workflowRepositories",
                                                       "agentListener", "decisionOutcomeDms", "stargateRequest",
                                                       "channelStatus", "channelStatusSupported"}}
    write_json(INPUTS / "answers.json", serial)


def demo_channels():
    channels = read_json(PAYLOAD / "scripts/local-stack/irc-channels.json", [])
    return [row["name"] for row in channels if isinstance(row, dict) and "name" in row]


def apt_mirrors(sources=Path("/etc/apt")):
    """The package mirrors this VM's enabled apt sources name (one-line and deb822 formats), as base URLs."""
    found = []
    files = [sources / "sources.list", *sorted((sources / "sources.list.d").glob("*.list")),
             *sorted((sources / "sources.list.d").glob("*.sources"))]
    for path in files:
        try:
            text = path.read_text()
        except OSError:
            continue
        if path.suffix == ".sources":
            # deb822: one stanza per paragraph; "Enabled: no" switches a stanza off.
            for stanza in re.split(r"\n\s*\n", text):
                fields = {}
                for line in stanza.splitlines():
                    key, _, value = line.split("#", 1)[0].partition(":")
                    if value:
                        fields[key.strip().lower()] = value.split()
                if fields.get("enabled", ["yes"])[0].lower() != "no":
                    found += fields.get("uris", [])
            continue
        for line in text.splitlines():
            words = line.split("#", 1)[0].split()
            if words[:1] in (["deb"], ["deb-src"]):
                found += [word for word in words[1:] if not word.startswith("[")][:1]
    return list(dict.fromkeys(url for url in found if url.startswith(("http://", "https://"))))


def apt_proxies():
    """apt's own proxies by scheme (Acquire::http::Proxy, Acquire::https::Proxy), which its downloads use."""
    try:
        dump = subprocess.run(["apt-config", "dump"], capture_output=True, text=True, timeout=10, check=False).stdout
    except (OSError, subprocess.TimeoutExpired):
        return {}
    proxies = {}
    for line in (dump or "").splitlines():
        match = re.fullmatch(r'Acquire::(https?)::Proxy "([^"]*)";', line.strip())
        if match and match.group(2).lower() not in ("", "direct", "false"):
            proxies[match.group(1)] = match.group(2)
    return proxies


def docker_ready():
    """Whether Docker with its Compose plugin is already installed, so Docker's repository is not needed."""
    if not shutil.which("docker"):
        return False
    try:
        return subprocess.run(["docker", "compose", "version"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              timeout=20, check=False).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def outbound_targets(answers):
    """What the install downloads from, as (label, URL, proxy): GitHub (public Stargate and pinned tool releases),
    Docker's repository when the VM runs containers and has no Docker yet, the npm registry when it builds the
    API image with the web app, and the package mirrors, probed through apt's own proxy as apt reaches them."""
    targets = [("GitHub", "https://github.com", None)]
    if (answers.get("api") or answers.get("irc") == "local") and not docker_ready():
        targets.append(("Docker's package repository", "https://download.docker.com", None))
    if answers.get("api"):
        # The API image builds the web app, installing its packages.
        targets.append(("the npm registry", "https://registry.npmjs.org", None))
    proxies = apt_proxies()
    targets += [("the package mirror", url, proxies.get(urlsplit(url).scheme)) for url in apt_mirrors()]
    return targets


def reachable(url, proxy=None):
    """Whether a URL answers at all. proxy: one to use instead of the environment's, such as apt's."""
    opener = build_opener(ProxyHandler({"http": proxy, "https": proxy})) if proxy else None
    request = Request(url, method="HEAD", headers={"User-Agent": "subspace-setup"})
    try:
        with (opener.open if opener else urlopen)(request, timeout=OUTBOUND_TIMEOUT):
            return True
    except HTTPError:
        return True  # It answered.
    except (URLError, OSError, ValueError):
        return False


def check_outbound(answers):
    """Stop at once, saying what to open, when the VM cannot reach what the install downloads; without this a
    run with no outbound access waits minutes on its first download and fails without saying why."""
    targets = outbound_targets(answers)
    with ThreadPoolExecutor(max_workers=len(targets)) as pool:
        results = list(pool.map(lambda target: reachable(target[1], target[2]), targets))
    missing = [f"{label} ({urlsplit(url).hostname}{' through apt' + chr(39) + 's proxy' if proxy else ''})"
               for (label, url, proxy), ok in zip(targets, results) if not ok]
    require(not missing, "This VM has no outbound access to " + ", ".join(missing) + ", which the install "
            "downloads from. " + runtime.OUTBOUND_HELP)


def latest_stargate():
    try:
        return stargate_source.latest_release(runtime.STARGATE_REPO, runtime.OUTBOUND_HELP)
    except runtime.Invalid as error:
        raise SetupError(str(error)) from None


def usage_guard_answers(args, answers):
    try:
        installed = read_json(INPUTS / "fleet.json", {}) or {}
        saved = installed.get("usageGuard", answers.get("usageGuard", {}))
        guard = dict(fleet_validate.fields(saved, "usageGuard", "enabled claude codex"))
        if args.usage_guard is not None:
            guard["enabled"] = args.usage_guard
        for key in ("warning", "cutoff"):
            for value in getattr(args, f"usage_guard_{key}"):
                provider, separator, number = value.partition("=")
                if not separator:
                    provider, number = "", provider
                require((not provider or provider in runtime.PROVIDERS) and re.fullmatch(r"[0-9]{1,2}", number),
                        f"--usage-guard-{key} expects [claude=|codex=]PERCENT from 0 to 99.")
                for name in (provider,) if provider else runtime.PROVIDERS:
                    provider_limits = fleet_validate.fields(guard.get(name, {}), f"usageGuard.{name}", "warning cutoff")
                    guard[name] = {**provider_limits, key: int(number)}
        return runtime.usage_guard_config(guard)
    except runtime.Invalid as error:
        raise SetupError(str(error)) from None


def prefer_installed_fleet(inputs):
    path = FLEET_ETC / "fleet.json"
    return read_json(path, inputs) if os.access(path, os.R_OK) else inputs


def fleet_config(answers, members, irc_ref, stargate_pin, api_block=None, stargate_api=False, history=None, *, hook,
                 irc_derived=False):
    # The fleet installer names Starbase, the command channel and the ship channels itself (standard_channels).
    slug = answers["slug"]
    extra_channels = demo_channels() if answers["demo"] else []
    config = {
        "slug": slug,
        "name": answers["name"],
        "officerNames": answers.get("officerNames", "prefixed"),
        "rearAdmiral": members[0],
        "captains": members[1:],
        "crew": {family: {"count": count} for family, count in answers["crew"].items()},
        "operatorUsers": [answers["operator"]],
        "irc": {
            "mode": "local",
            "allowedAccounts": [answers["admin"]],
            "advertise": paired_irc_address(answers) or {"host": LOOPBACK, "port": IRC_PLAIN, "tls": False},
            # irc_derived: irc_ref is irc_source's projection of the payload under the contract the survey verifies.
            "compose": {"ref": irc_ref, **({"payloadDerived": True} if irc_derived else {}),
                        "operator": OPERATOR_ACCOUNT, "channels": extra_channels},
        },
    }
    if history:
        config["irc"]["compose"]["history"] = history
    if answers["irc"] == "local" and hook.get("IRC_AUTH_HOOK_TOKEN_FILE") == f"{API_IRC_MOUNT}/hook-token":
        config["irc"]["compose"]["localApiIrcHook"] = str(INPUTS / "api-irc-auth" / "hook-token")
    if answers["irc"] == "local" and answers.get("ircAuth") == "certificate":
        tls = INPUTS / "irc-tls"
        config["irc"].update(auth="certificate", tls=True, port=IRC_TLS, caFile=str(tls / "cert.pem"))
        config["irc"]["compose"].update(tlsCert=str(tls / "cert.pem"), tlsKey=str(tls / "key.pem"))
    if answers["irc"] == "remote":
        config["irc"] = {
            "mode": "remote", "host": answers["ircHost"], "port": answers["ircPort"], "tls": True,
            "allowedAccounts": [answers["admin"]],
            # Certificates by default. The shared server ./install.sh irc-server runs (irc_server.py) seeds each
            # officer's account with the password in this fleet's bundle, so those fleets use passwords.
            "auth": answers.get("ircAuth", "password"),
        }
        if answers.get("ircCa"):
            config["irc"]["caFile"] = answers["ircCa"]
    if "fleetAudit" in answers:
        config["irc"]["fleetAudit"] = answers["fleetAudit"]
    previous = read_json(INPUTS / "fleet.json", {})
    installed = prefer_installed_fleet(previous)
    installed_irc = installed.get("irc", {})
    if isinstance(installed_irc, dict) and "permissionSource" in installed_irc:
        if config["irc"]["mode"] != "remote":
            raise SetupError("The fleet uses API-backed IRC permissions. Change the permission source explicitly before switching to local IRC.")
        config["irc"]["permissionSource"] = installed_irc["permissionSource"]
        config["irc"].pop("allowedAccounts")
    elif config["irc"]["mode"] == "remote" and same_remote_irc(answers, {}, previous):
        # Keep explicit human grants only for the same server and administrator.
        prior = previous["irc"]
        accounts = prior.get("allowedAccounts")
        if (isinstance(accounts, list) and accounts[:1] == [answers["admin"]]
                and prior.get("caFile") == config["irc"].get("caFile")):
            config["irc"]["allowedAccounts"] = accounts
    if endpoints := answers.get("agentEgress", previous.get("agentEgress", [])):
        config["agentEgress"] = endpoints
    if answers.get("captainPeerMessages", previous.get("captainPeerMessages", False)):
        config["captainPeerMessages"] = True
        if ("captainReviewPeers" in previous and config["irc"]["mode"] == "remote"
                and same_remote_irc(answers, {}, previous)
                and all(previous["irc"].get(k) == config["irc"].get(k) for k in ("tls", "caFile"))):
            config["captainReviewPeers"] = previous["captainReviewPeers"]
    if policy := answers.get("captainTools", previous.get("captainTools")):
        config["captainTools"] = policy
    config["toolchains"], packages = toolchain_settings(read_json(INPUTS / TOOLCHAIN_RECORD), previous)
    if packages:
        config["systemPackages"] = packages
    # Keep explicit answers and installed models. Write the new defaults only for a fresh fleet definition.
    chosen = answers.get("crewModels", {})
    for family, crew in config["crew"].items():
        default = (previous.get("crew", {}).get(family) or {}).get("model") if previous else CREW_MODEL_DEFAULTS[family]
        model = chosen.get(family, default)
        if model:
            crew["model"] = model
    # Keep anything the operator added by hand, such as private repositories, GitHub Apps or stakeholders.
    for key in ("harness", "stakeholders", "usage", "medical", "engineer", "maintenance",
                "githubPolicy", "dashboard", "proxy", "agentsview", "screenshots", "memory", "officerCode",
                "sites", "fleetCheckout", "sharedBuildCapacity"):
        if key in previous:
            config[key] = previous[key]
    stakeholder_chat = dict(config.get("stakeholders") or {})
    installed_teams = (installed.get("stakeholders") or {}).get("teams")
    if "teams" in stakeholder_chat and stakeholder_chat["teams"] is None:
        stakeholder_chat.pop("teams")
        config["stakeholders"] = stakeholder_chat
    elif config["irc"].get("permissionSource") == "subspace":
        requested_teams = stakeholder_chat.get("teams") or {}
        if isinstance(installed_teams, dict) and "projectChatAccess" in installed_teams and "projectChatAccess" not in requested_teams:
            config["stakeholders"] = {**stakeholder_chat, "teams": installed_teams}
    if answers.get("localDemo"):
        # The demo API's name on the overlay, served by the fleet's web server.
        config["sites"] = [*(site for site in config.get("sites", []) if site.get("name") != LOCAL_DEMO_SITE["name"]),
                           LOCAL_DEMO_SITE]
    preview = {**previous.get("mockupPreviews", {}), **answers.get("mockupPreviews", {})}
    if preview.get("url") is None:
        preview.pop("url", None)
    config["mockupPreviews"] = {**preview, "enabled": preview.get("enabled", True) and len(members) > 1}
    config["impeccable"] = answers.get("impeccable", previous.get("impeccable", True))
    view = config.get("agentsview", {})
    if not answers.get("agentsview", True) or "enabled" in view:
        config["agentsview"] = {**view, "enabled": answers.get("agentsview", True)}
    for key in ("captainMergeRepositories", "workflowRepositories"):
        if key in answers:
            config["githubPolicy"] = {**config.get("githubPolicy", {}), key: answers[key]}
    # Each role's memory hard cap and the VM's swap: this or an earlier run's answer, over one set by hand. A role's
    # auto is written as auto, which the installer reads as its sizing over a fleet-wide memory.max (an officer's
    # own memory still wins); auto is swap's default, so it needs no entry.
    limits = dict(config.get("memory") or {})
    for key, value in answers.get("memory", {}).items():
        if key == "swap":
            if value == "auto":
                limits.pop("swap", None)
            else:
                limits["swap"] = value
            continue
        limits[key] = {**(limits.get(key) or {}), "max": value}
    # Whether setup runs the API and its PostgreSQL on this VM, for which the installer's sizing leaves room. The api
    # block cannot say so: setup writes it only when it registers the fleet (ApiMode.registration), not when the
    # operator does.
    if answers.get("api"):
        limits["localApi"] = True
    else:
        limits.pop("localApi", None)
    if limits:
        config["memory"] = limits
    else:
        config.pop("memory", None)
    # Each role's model and effort: this or an earlier run's answer, over one set in fleet.json by hand.
    harness = dict(config.get("harness") or {})
    officers = answers.get("officerModels", {})
    resets = [role for role in OFFICER_ROLES if any(key in officers.get(role, {}) and not officers[role][key]
                                                    for key in ("model", "effort"))]
    shared = {key: harness[key] for key in ("family", "model", "effort") if key in harness}
    if resets and shared:
        # '' returns a role to its default, so a fleet-wide model set by hand no longer applies to it. Each role
        # takes what it ran as its own block first, so the other role keeps it; the reset below then clears it.
        resolved = {role: resolved_officer(harness, role) for role in OFFICER_ROLES}
        for key in shared:
            harness.pop(key)
        for role in OFFICER_ROLES:
            block = {key: val for key, val in (harness.get(role) or {}).items() if key not in ("family", "model", "effort")}
            harness[role] = {**block, **resolved[role]}
        kept = [role for role in OFFICER_ROLES if role not in resets]
        say(f"fleet.json's fleet-wide harness {', '.join(f'{key} {val}' for key, val in shared.items())} no longer "
            f"applies to {' or '.join(OFFICER_ROLES[role] for role in resets)}"
            + (f"; {' and '.join(OFFICER_ROLES[role] for role in kept)} keeps it, now as "
               f"{' and '.join(f'harness.{role}' for role in kept)}." if kept else "."))
    for role, choice in officers.items():
        block = dict(harness.get(role) or {})
        if choice.get("model"):
            block.update(model=choice["model"], family=runtime.model_family(choice["model"]))
        elif "model" in choice:
            block.pop("model", None)
            block.pop("family", None)
        if choice.get("effort"):
            block["effort"] = choice["effort"]
        elif "effort" in choice:
            block.pop("effort", None)
        if block:
            harness[role] = block
        else:
            harness.pop(role, None)
    if harness:
        config["harness"] = harness
    else:
        config.pop("harness", None)
    repositories = previous.get("repositories", [])
    if "repositories" in answers:
        # This run's answer replaces the list; a repository that stays keeps its visibility, and its ID
        # unless this answer names one.
        known = {row.get("url"): row for row in repositories if isinstance(row, dict)}
        repositories = [{**known[url], "id": name} if named and url in known else known.get(url, {"id": name, "url": url})
                        for name, url, named in answers["repositories"]]
    config["repositories"] = repositories
    by_id = {person["id"]: person for person in [previous.get("rearAdmiral", {}), *previous.get("captains", [])]
             if isinstance(person, dict) and "id" in person}
    for person in [config["rearAdmiral"], *config["captains"]]:
        for key, value in by_id.get(person["id"], {}).items():
            if key == "crew" and key in person:
                # A ship override changes counts only. Keep its models and effort settings.
                for family, team in person["crew"].items():
                    person["crew"][family] = {**value.get(family, {}), **team}
            else:
                person.setdefault(key, value)
    operators = previous.get("operatorUsers", [])
    config["operatorUsers"] = list(dict.fromkeys([answers["operator"], *operators]))
    config["usageGuard"] = runtime.usage_guard_config(answers.get("usageGuard", {}))
    if answers.get("stargate", {}).get("ref") == runtime.STARGATE_DEFAULT:
        stargate_pin = {"repo": stargate_pin["repo"], "resolvedRef": stargate_pin["ref"]}
    config["stargate"] = stargate_pin
    if stargate_api:
        config["stargate"]["api"] = {"port": STARGATE_API_PORT}
    if api_block:
        config["api"] = dict(api_block)
        # An address the operator gave; without one, the installer records the SSH tunnel's end.
        if stargate_api and answers.get("fleetApiUrl"):
            config["api"]["fleetApiUrl"] = answers["fleetApiUrl"]
    elif answers.get("apiUrl"):
        # A hosted API: the officers enrol through Stargate, and this VM keeps no administrator token.
        config["api"] = {"url": answers["apiUrl"], "enrolment": True}
        if stargate_api and answers.get("fleetApiUrl"):
            config["api"]["fleetApiUrl"] = answers["fleetApiUrl"]
    previous_api = previous.get("api") or {}
    if runtime.enrolled(config):
        requested_status = answers.get("channelStatus")
        previous_status = previous_api.get("channelStatus") if previous_api.get("enrolment") else None
        if requested_status is not None and isinstance(previous_status, dict) and previous_status.get("automatic"):
            previous_status = {"fleet": None, **previous_status}
        if requested_status is False:
            if isinstance(previous_status, dict):
                config["api"]["channelStatus"] = {**previous_status, "enabled": False, "automatic": False}
            else:
                config["api"]["channelStatus"] = False
        elif requested_status is True:
            # New and previously disabled fleets follow the signed assignment. Keep hand-set bindings.
            saved = previous_status if isinstance(previous_status, dict) else {"fleet": None}
            config["api"]["channelStatus"] = {key: value for key, value in saved.items()
                                              if key not in ("enabled", "automatic")}
        elif previous_api.get("enrolment") and "channelStatus" in previous_api:
            config["api"]["channelStatus"] = previous_status
    # Keep hand-set timings and omit unsupported feature keys when their effective value is off.
    if dispatch := planned_dispatch(answers, previous, config.get("api")):
        config["agentDispatch"] = dispatch
    if watches := answers.get("incidentMonitoring"):
        config["incidentMonitoring"] = watches
    return config


# fleet.json's harness block for each officer role, and who it is.
OFFICER_ROLES = {"captain": "the captains", "rearAdmiral": "the rear admiral"}


# Toolchains ------------------------------------------------------------------

def blank_record():
    return {"tools": [], "packages": [], "declined": {"tools": [], "packages": []}, "examined": [], "proposal": None}


def configured_rows(value):
    """fleet.json's toolchains as one row per tool version, Node 24 included unless node is false."""
    try:
        tools = runtime.toolchain_config(value if isinstance(value, dict) else {})
    except runtime.Invalid as error:
        raise SetupError(f"fleet.json's toolchains: {error}") from None
    return [{"tool": spec, "version": version, "install": entry["install"], "options": entry["options"]}
            for spec, entry in tools.items() for version in entry["versions"]]


def configured_packages(value):
    try:
        return runtime.toolchains.package_config(value if value is not None else [])
    except runtime.Invalid as error:
        raise SetupError(f"fleet.json's systemPackages: {error}") from None


def source_text(sources):
    """Where a confirmed item came from, in a few words."""
    if not sources:
        return "no recorded source"
    first = sources[0]
    if "by" in first:
        return {"default": "the installer's default", "fleet.json": "fleet.json", "listed": "listed by hand"}.get(
            first["by"], first["by"])
    more = f" and {len(sources) - 1} more" if len(sources) > 1 else ""
    return f"{toolchains.source_label(first)}{more}"


def parse_toolchain_items(value):
    """--toolchains TOOL@VERSION,-TOOL,-TOOL@VERSION as (remove, tool, version or None) triples."""
    items = []
    for raw in (part.strip() for part in value.split(",")):
        if not raw:
            continue
        remove, text = raw.startswith("-"), raw.removeprefix("-")
        tool, version = text, None
        match = re.fullmatch(r"(.+)@([A-Za-z0-9][A-Za-z0-9._+-]*)", text)
        if match and not match.group(1).endswith(":"):
            tool, version = match.groups()
        try:
            runtime.toolchains.tool_name(tool)
            if version is not None:
                runtime.toolchains.tool_version(version, tool)
        except runtime.Invalid as error:
            raise SetupError(f"--toolchains: {error}") from None
        require(remove or version, f"--toolchains: name {tool}'s version, as {tool}@VERSION (such as node@24).")
        items.append((remove, tool, version))
    return items


def parse_package_items(value):
    items = []
    for raw in (part.strip() for part in value.split(",")):
        if not raw:
            continue
        remove, name = raw.startswith("-"), raw.removeprefix("-")
        require(re.fullmatch(toolchains.PACKAGE, name), f"--system-packages: {name!r} is not a Debian package name "
                "apt installs, such as libssl-dev: no version, release, pattern or trailing minus (which apt reads "
                "as a removal).")
        items.append((remove, name))
    return items


def proposed_items(record, kind, name, version=None):
    """The pending proposal's items for a tool version or a package: more than one when repositories ask for the
    same version with different options."""
    proposal = record.get("proposal") or {}
    return [item for item in proposal.get("items", []) if item["kind"] == kind and item["name"] == name
            and item["version"] == version]


def proposed_item(record, kind, name, version=None):
    return next(iter(proposed_items(record, kind, name, version)), None)


def confirm_tool(record, tool, version, today):
    """Add a confirmed tool version to the record, with the proposal's sources and options. mise applies one set
    of options to every version of a tool, so the new version's options are joined with those already confirmed
    for the tool (toolchains.merge_options), and every version gets the result; a disagreement stops setup with
    a message saying what to choose. Returns the line for the operator."""
    proposed = proposed_items(record, "tool", tool, version)
    existing = [item for item in record["tools"] if item["tool"] == tool]
    try:
        options = {}
        for item in proposed:
            options = toolchains.merge_options(options, item["options"], tool)
        merged = options
        for item in existing:
            merged = toolchains.merge_options(item["options"], merged, tool)
    except runtime.Invalid as error:
        raise SetupError(f"--toolchains {tool}@{version}: {error}") from None
    changed = [item for item in existing if item["options"] != merged]
    for item in existing:
        item["options"] = merged
    sources = [source for item in proposed for source in item["sources"]]
    if any(item["version"] == version for item in existing):
        # Confirmed already; a proposal asking for it with other options still adds them.
        line = f"{tool}@{version} is already in the toolchains"
    else:
        install = existing[0]["install"] if existing else proposed[0]["where"] if proposed and proposed[0].get(
            "where") in ("shared", "user") else toolchains.default_install(tool)
        record["tools"].append({"tool": tool, "version": version, "install": install, "options": merged,
                                "sources": list({json.dumps(source, sort_keys=True): source
                                                 for source in sources}.values()) or [{"by": "listed"}],
                                "confirmed": today})
        line = f"confirmed {tool}@{version}" + (f", from {source_text(sources)}" if proposed else ", listed by hand")
    if changed or merged != options:
        line += (f"; mise applies {tool}'s options to every version, so every {tool} version now has "
                 f"{toolchains.options_label(merged)}")
    return line


def hand_edits(record, rows, packages, previous, today):
    """Record the operator's hand edits to fleet.json's toolchains and systemPackages, and return lines saying so.

    A hand edit is a difference between fleet.json now and what setup last wrote into it (the record's
    "generated", saved only once fleet.json is written: write_fleet). Comparing with the record instead would take
    a run that stopped between writing the record and writing fleet.json for hand edits, and undo what that run
    did, such as restoring a tool it had just removed."""
    lines = []
    baseline = record.get("generated")
    if baseline is None:
        # A record from before setup kept what it wrote: fleet.json as the record would have it written.
        baseline = dict(zip(("toolchains", "systemPackages"), toolchain_settings(record, previous)))
    before = {(row["tool"], row["version"]): row for row in configured_rows(baseline.get("toolchains", {}))}
    before_packages = configured_packages(baseline.get("systemPackages"))
    now = {(row["tool"], row["version"]): row for row in rows}
    for key, row in now.items():
        kept = next((item for item in record["tools"] if (item["tool"], item["version"]) == key), None)
        if key not in before:
            if kept is None:
                record["tools"].append({**row, "sources": [{"by": "fleet.json"}], "confirmed": today})
                lines.append(f"recorded {row['tool']}@{row['version']}, which fleet.json lists")
        elif (before[key]["install"], before[key]["options"]) != (row["install"], row["options"]) \
                and kept is not None and (kept["install"], kept["options"]) != (row["install"], row["options"]):
            kept.update(install=row["install"], options=row["options"])
            lines.append(f"recorded {row['tool']}@{row['version']}'s install and options from fleet.json")
    for key in [key for key in before if key not in now]:
        item = next((item for item in record["tools"] if (item["tool"], item["version"]) == key), None)
        if item is not None:
            lines.append(f"kept {item['tool']}@{item['version']} (confirmed {item['confirmed']}, from "
                         f"{source_text(item['sources'])}), which fleet.json no longer lists; "
                         f"'subspace-setup --toolchains=-{item['tool']}@{item['version']}' removes it")
    recorded = {item["package"]: item for item in record["packages"]}
    for name in packages:
        if name not in before_packages and name not in recorded:
            record["packages"].append({"package": name, "sources": [{"by": "fleet.json"}], "confirmed": today})
            lines.append(f"recorded the system package {name}, which fleet.json lists")
    for name in before_packages:
        if name not in packages and name in recorded:
            lines.append(f"kept the system package {name} (confirmed {recorded[name]['confirmed']}), which "
                         f"fleet.json no longer lists; 'subspace-setup --system-packages=-{name}' removes it")
    return lines


def write_fleet(config_path, config):
    """Write fleet.json, then note in the toolchains record the toolchains and systemPackages it was written with:
    the baseline for the next run's hand edits (hand_edits). Each write is atomic; if setup stops between the two,
    the next run sees the difference as setup's own, not the operator's."""
    write_json(config_path, config)
    record = read_json(INPUTS / TOOLCHAIN_RECORD)
    if record is not None:
        record["generated"] = {"toolchains": config.get("toolchains", {}),
                               "systemPackages": config.get("systemPackages", [])}
        write_json(INPUTS / TOOLCHAIN_RECORD, record)


def update_toolchains(args, answers):
    """Bring the recorded toolchains up to date and return what changed, as lines for the operator.

    The record starts from fleet.json (or the installer's default, Node 24), so an existing fleet's toolchains keep
    working; later hand edits to fleet.json are recorded too. --toolchains and --system-packages confirm or remove
    items, a confirmed item taking its sources from the pending proposal. Answering a proposal settles it: its
    repositories count as examined and what was not confirmed is recorded as declined. Nothing confirmed is dropped
    unless this run removes it by name, and nothing is added that nobody named."""
    lines = []
    path = INPUTS / "fleet.json"
    previous = read_json(path, {}) or {}
    rows = configured_rows(previous.get("toolchains", {}))
    packages = configured_packages(previous.get("systemPackages"))
    listed = previous.get("toolchains") if isinstance(previous.get("toolchains"), dict) else {}
    today = time.strftime("%Y-%m-%d", time.gmtime())
    record = read_json(INPUTS / TOOLCHAIN_RECORD)
    if record is None:
        record = blank_record()
        for row in rows:
            by = "fleet.json" if row["tool"] in listed else "default"
            record["tools"].append({**row, "sources": [{"by": by}], "confirmed": today})
        record["packages"] = [{"package": name, "sources": [{"by": "fleet.json"}], "confirmed": today}
                              for name in packages]
        # What fleet.json has now is the baseline for telling hand edits from setup's own writes.
        record["generated"] = {"toolchains": previous.get("toolchains", {}),
                               "systemPackages": previous.get("systemPackages", [])}
        if previous:
            lines.append("recorded the fleet's toolchains from fleet.json: " + (", ".join(
                f"{row['tool']}@{row['version']}" for row in record["tools"]) or "none") + (
                f"; system packages {', '.join(packages)}" if packages else ""))
    elif path.exists():
        lines += hand_edits(record, rows, packages, previous, today)
    confirmed = set()
    if args.toolchains not in (None, "derive", "none"):
        for remove, tool, version in parse_toolchain_items(args.toolchains):
            matching = [item for item in record["tools"] if item["tool"] == tool and version in (None, item["version"])]
            if remove:
                for item in matching:
                    record["tools"].remove(item)
                    lines.append(f"removed {tool}@{item['version']} from the toolchains (it stays installed)")
                if not matching:
                    lines.append(f"{tool}{'@' + version if version else ''} is not in the toolchains")
                continue
            confirmed.add(("tool", tool, version))
            lines.append(confirm_tool(record, tool, version, today))
    if args.system_packages is not None:
        for remove, name in parse_package_items(args.system_packages):
            matching = [item for item in record["packages"] if item["package"] == name]
            if remove:
                for item in matching:
                    record["packages"].remove(item)
                    lines.append(f"took the system package {name} off the list (it stays installed)")
                continue
            confirmed.add(("package", name, None))
            if not matching:
                proposed = proposed_item(record, "package", name)
                record["packages"].append({"package": name, "sources": proposed["sources"] if proposed
                                           else [{"by": "listed"}], "confirmed": today})
                lines.append(f"confirmed the system package {name}" + (
                    f", from {source_text(proposed['sources'])}" if proposed else ", listed by hand"))
    proposal = record.get("proposal")
    if proposal and (args.toolchains not in (None, "derive") or args.system_packages is not None):
        if args.toolchains == "none":
            lines.append(f"dropped the unanswered toolchain proposal from {', '.join(proposal['repositories'])}")
        else:
            declined = [item for item in proposal["items"] if not item.get("configured")
                        and (item["kind"], item["name"], item["version"]) not in confirmed]
            for item in declined:
                kind = "tools" if item["kind"] == "tool" else "packages"
                record["declined"][kind].append({"name": item["name"], "version": item["version"],
                                                 "sources": item["sources"], "declined": today})
            record["examined"] = list(dict.fromkeys([*record["examined"], *proposal["repositories"]]))
            lines.append(f"answered the toolchain proposal from {', '.join(proposal['repositories'])}"
                         + (f"; not confirmed, so recorded as declined: "
                            f"{', '.join(toolchains.item_label(item) for item in declined)}" if declined else ""))
        record["proposal"] = None
    write_json(INPUTS / TOOLCHAIN_RECORD, record)
    return record, lines


def toolchain_settings(record, previous):
    """fleet.json's toolchains and systemPackages, from the record (before one exists, as fleet.json has them)."""
    if record is None:
        return previous.get("toolchains", dict(toolchains.DEFAULT_TOOLS)), list(previous.get("systemPackages", []))
    tools = {}
    for row in record["tools"]:
        entry = tools.setdefault(row["tool"], {"versions": [], "install": row["install"], "options": {}})
        entry["versions"].append(row["version"])
        try:
            # Confirming keeps one set of options per tool; a record edited by hand is checked the same way.
            entry["options"] = toolchains.merge_options(entry["options"], row["options"], row["tool"])
        except runtime.Invalid as error:
            raise SetupError(f"{INPUTS / TOOLCHAIN_RECORD}: {error}") from None
    result = {} if "node" in tools else {"node": False}
    for spec, entry in tools.items():
        versions = entry["versions"][0] if len(entry["versions"]) == 1 else entry["versions"]
        if entry["install"] == toolchains.default_install(spec) and not entry["options"]:
            result[spec] = versions
        else:
            result[spec] = {"version": versions,
                            **({"install": entry["install"]} if entry["install"] != toolchains.default_install(spec)
                               else {}),
                            **({"options": entry["options"]} if entry["options"] else {})}
    return result, [row["package"] for row in record["packages"]]


def propose_toolchains(config, record, everything=False):
    """Detect what the repositories need, from those not examined yet (every one with everything), as an annotated
    proposal; None when there is no such repository."""
    repositories = [row["id"] for row in config.get("repositories", []) if isinstance(row, dict) and "id" in row]
    examined = set() if everything else set(record.get("examined", []))
    new = [repository for repository in repositories if repository not in examined]
    if not new:
        return None
    rear = config["rearAdmiral"]["id"]
    proposal = toolchains.detect({repository: REFERENCES / rear / repository for repository in new})
    try:
        tools = runtime.toolchain_config(config.get("toolchains", {}))
    except runtime.Invalid as error:
        raise SetupError(f"fleet.json's toolchains: {error}") from None
    homes = [AGENT_HOMES / person["id"] for person in [config["rearAdmiral"], *config.get("captains", [])]]
    return toolchains.annotate(proposal, tools, config.get("systemPackages", []), homes)


def uncloned(proposal):
    """The proposal's repositories that are not cloned on this VM yet."""
    return [entry["repository"] for entry in proposal["unknown"] if not entry["file"]]


def record_proposal(record, proposal):
    """Keep a proposal for the person to answer. One with nothing to confirm (everything configured already, or
    named only by documentation, which the confirming command leaves out) is answered at once: its repositories
    count as examined, and its documentation-only items are recorded as declined, as when a person answers."""
    cloned = [repository for repository in proposal["repositories"] if repository not in uncloned(proposal)]
    proposal = {**proposal, "repositories": cloned}
    if toolchains.confirmable(proposal["items"]):
        record["proposal"] = proposal
    else:
        today = time.strftime("%Y-%m-%d", time.gmtime())
        for item in proposal["items"]:
            if not item.get("configured"):
                kind = "tools" if item["kind"] == "tool" else "packages"
                record["declined"][kind].append({"name": item["name"], "version": item["version"],
                                                 "sources": item["sources"], "declined": today})
        record["examined"] = list(dict.fromkeys([*record["examined"], *cloned]))
        record["proposal"] = None
    write_json(INPUTS / TOOLCHAIN_RECORD, record)


def show_proposal(proposal, save, record=None):
    """Print a proposal; with save, record it for the person to answer."""
    if uncloned(proposal) == proposal["repositories"]:
        say("the repositories are not cloned on this VM yet: setup proposes their toolchains after the install "
            "clones them")
        return
    say("toolchain proposal" + ("" if save else " (dry run: not recorded)") + ":")
    print("\n".join(toolchains.proposal_lines(proposal)), flush=True)
    if save:
        record_proposal(record, proposal)


def propose_safely(config, record, save):
    """Detect and show (with save, record) a proposal from the repositories not examined yet. Repositories are less
    trusted than the operator, and detection reads them: whatever goes wrong here is reported, and setup carries on
    to the lockdown."""
    try:
        if proposal := propose_toolchains(config, record):
            show_proposal(proposal, save, record)
    except Exception as error:  # Detection never stops setup, so it never leaves a fleet without its lockdown.
        say(f"WARNING: the toolchain proposal failed ({type(error).__name__}: {error}); setup carries on without it. "
            "Run 'sudo subspace-setup toolchains detect' to try again.")


def record_lines(record):
    """'subspace-setup toolchains': the recorded toolchains, with their sources, and what waits for an answer."""
    lines = ["Toolchains, as confirmed:"]
    lines += [f"  {row['tool']}@{row['version']}: {toolchains.where_label(row['install'])}"
              + (f", options {row['options']}" if row["options"] else "")
              + f"; confirmed {row['confirmed']}, from {source_text(row['sources'])}" for row in record["tools"]] \
        or ["  none"]
    if record["packages"]:
        lines.append("System packages, as confirmed:")
        lines += [f"  {row['package']}: confirmed {row['confirmed']}, from {source_text(row['sources'])}"
                  for row in record["packages"]]
    declined = [*record["declined"]["tools"], *record["declined"]["packages"]]
    if declined:
        lines.append("Declined (not proposed again; 'subspace-setup toolchains detect --all' proposes them again): "
                     + ", ".join(f"{row['name']}" + (f"@{row['version']}" if row["version"] else "")
                                 for row in declined))
    lines.append("Repositories examined: " + (", ".join(record["examined"]) or "none"))
    if record.get("proposal"):
        lines.append("Waiting for an answer:")
        lines += toolchains.proposal_lines(record["proposal"])
    return lines


def toolchains_command(argv):
    """subspace-setup toolchains [detect [--all]] [--json]"""
    parser = argparse.ArgumentParser(prog="subspace-setup toolchains", description="Show the fleet's recorded "
                                     "toolchains, or propose what its repositories need (detect).")
    parser.add_argument("action", nargs="?", choices=["show", "detect"], default="show")
    parser.add_argument("--all", action="store_true", help="detect: read every repository again, not only those "
                        "added since the last answered proposal, and propose again what was declined")
    parser.add_argument("--json", action="store_true", help="print JSON")
    args = parser.parse_args(argv)
    config = read_json(INPUTS / "fleet.json")
    require(config, "Set the fleet up first: subspace-setup has no fleet.json on this VM.")
    record = read_json(INPUTS / TOOLCHAIN_RECORD)
    if args.action == "show":
        require(record is not None, "No toolchains are recorded yet: the next 'subspace-setup' run records "
                "fleet.json's.")
        print(json.dumps(record, indent=2) if args.json else "\n".join(record_lines(record)))
        return
    require(os.geteuid() == 0, "Run 'subspace-setup toolchains detect' as root: it reads the repositories the rear "
            "admiral's reference checkouts hold.")
    record = record or blank_record()
    proposal = propose_toolchains(config, record, args.all)
    if proposal is None:
        say("every repository has been examined: nothing new to propose ('--all' reads them all again)")
        return
    if args.json:
        print(json.dumps(proposal, indent=2))
        record_proposal(record, proposal)
        return
    show_proposal(proposal, True, record)


def resolved_officer(harness, role):
    """The family, model and effort a role runs with fleet.json's harness, as the fleet installer resolves it."""
    key = "captain" if role == "captain" else "rear_admiral"
    try:
        hull = runtime.harness_config({k: v for k, v in harness.items() if k not in OFFICER_ROLES},
                                      {"type": "opencode", **runtime.OFFICER_DEFAULTS[key], "permissions": None})
        result = runtime.harness_config(harness.get(role) or {}, hull)
    except runtime.Invalid as error:
        raise SetupError(f"fleet.json's harness: {error}") from None
    return {"family": result["family"], "model": result["model"],
            **({"effort": result["effort"]} if result["effort"] else {})}


def fleet_secrets(secret_store, members, admin, token="", local_irc=True, dispatch_token="", certificates=False):
    # A shared IRC server owns the human accounts; a local one is seeded with the admin's. Officers who sign in
    # with certificates have no IRC password at all.
    humans = [admin] if local_irc else []
    officers = [] if certificates else [person["account"] for person in members]
    passwords = {account: secret_store.password(f"irc-{account}") for account in officers + humans}
    result = {
        "proxyKey": secret_store.get("proxy-key", lambda: secrets.token_urlsafe(32)),
        "ircPasswords": passwords,
    }
    if local_irc:
        result["ircOperatorPassword"] = secret_store.password("irc-operator")
    if token:
        result["apiToken"] = token
    if dispatch_token:
        result["rearAdmiralApiToken"] = dispatch_token
    return result


def irc_source(work):
    """Make a local checkout of subspace-irc from this payload in work, a new folder of this run's private scratch,
    and return its commit. The installer normally fetches the Subspace repository at a pinned commit. A
    deterministic local commit of the shipped subspace-irc folder works offline and for private clones, and changes
    only when that folder does. It stays in the prepared stage until apply publishes it under the installer lock.
    A folder that meets the projection contract (fleet_sections.irc_payload_problem) is committed exactly as the
    survey recomputes it, every file staged whatever ignore files say; any other is committed as before, and setup
    then declares no payload derivation (select)."""
    source = PAYLOAD / "subspace-irc"
    require((source / "compose.yaml").is_file(), "The payload has no subspace-irc/compose.yaml.")
    derived = fleet_sections.irc_payload_problem(source) is None
    shutil.copytree(source, work / "subspace-irc", symlinks=derived,
                    ignore=shutil.ignore_patterns(*fleet_sections.IRC_PAYLOAD_IGNORED))
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_ATTR_NOSYSTEM="1",
               GIT_AUTHOR_NAME=fleet_sections.IRC_PAYLOAD_AUTHOR, GIT_AUTHOR_EMAIL=fleet_sections.IRC_PAYLOAD_EMAIL,
               GIT_COMMITTER_NAME=fleet_sections.IRC_PAYLOAD_AUTHOR, GIT_COMMITTER_EMAIL=fleet_sections.IRC_PAYLOAD_EMAIL,
               GIT_AUTHOR_DATE=fleet_sections.IRC_PAYLOAD_DATE, GIT_COMMITTER_DATE=fleet_sections.IRC_PAYLOAD_DATE)
    git = ("git", "-C", work, "-c", "core.attributesFile=/dev/null", "-c", "core.excludesFile=/dev/null",
           "-c", "core.autocrlf=false", "-c", "core.fileMode=true", "-c", "commit.gpgsign=false")
    run(*git, "init", "-q", "--template=", "--object-format=sha1", env=env)
    run(*git, "add", "--all", *(("--force",) if derived else ()), env=env)
    run(*git, "commit", "-q", "-m", fleet_sections.IRC_PAYLOAD_MESSAGE, env=env)
    commit = run(*git, "rev-parse", "HEAD", capture=True, env=env)
    tree = run(*git, "rev-parse", "HEAD:subspace-irc", capture=True, env=env)
    require(not derived or fleet_sections.irc_payload_commit(tree) == commit,
            "The payload's IRC commit does not match its projection.")
    return commit


def key_matches_cert(certificate, key):
    """True when the unencrypted private key matches the first certificate's public key."""
    cert_pub = subprocess.run(["openssl", "x509", "-in", str(certificate), "-noout", "-pubkey"],
                              capture_output=True)
    key_pub = subprocess.run(["openssl", "pkey", "-in", str(key), "-pubout"],
                             capture_output=True)
    return (cert_pub.returncode == 0 and key_pub.returncode == 0
            and bool(cert_pub.stdout) and cert_pub.stdout == key_pub.stdout)


def local_demo_ca(folder):
    """One private P-256 root CA for the local demo's API and IRC certificates."""
    certificate, key = (folder / name for name in LOCAL_DEMO_CA)
    if certificate.is_file() and key.is_file() and key_matches_cert(certificate, key):
        return certificate, key
    if certificate.exists() or key.exists():
        say("local demo CA: the saved certificate and key do not match, so a new CA replaces them and "
            "certificates from the old CA no longer verify")
    folder.mkdir(mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="local-demo-ca-", dir=folder) as scratch:
        tmp_cert, tmp_key = Path(scratch) / LOCAL_DEMO_CA[0], Path(scratch) / LOCAL_DEMO_CA[1]
        run("openssl", "req", "-new", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
            "-sha256", "-days", "3650", "-subj", "/CN=Subspace local demo CA",
            "-addext", "basicConstraints=critical,CA:TRUE",
            "-addext", "keyUsage=critical,keyCertSign,cRLSign",
            "-addext", "subjectKeyIdentifier=hash",
            "-keyout", tmp_key, "-out", tmp_cert, capture=True)
        for path in (tmp_cert, tmp_key):
            path.chmod(0o600)
        tmp_cert.replace(certificate)
        tmp_key.replace(key)
    return certificate, key


def cert_chains_to_ca(certificate, key, ca_cert):
    """True when certificate and key match, certificate includes ca_cert, verifies against it, and has >30d left."""
    if not (certificate.is_file() and key.is_file()):
        return False
    if ca_cert.read_text() not in certificate.read_text():
        return False
    if not key_matches_cert(certificate, key):
        return False
    if subprocess.run(["openssl", "verify", "-CAfile", str(ca_cert), str(certificate)],
                      capture_output=True).returncode != 0:
        return False
    return subprocess.run(["openssl", "x509", "-in", str(certificate), "-noout",
                           "-checkend", str(LOCAL_DEMO_RENEW_SECONDS)],
                          capture_output=True).returncode == 0


def issue_local_demo_leaf(ca_cert, ca_key, out_cert, out_key, subject, san, days=LOCAL_DEMO_LEAF_DAYS):
    """Issue a P-256 server leaf certificate from ca_cert and write leaf + root to out_cert."""
    with tempfile.TemporaryDirectory(prefix="local-demo-leaf-", dir=out_cert.parent) as scratch:
        work = Path(scratch)
        csr, ext = work / "leaf.csr", work / "leaf.ext"
        leaf_cert, leaf_key = work / "leaf.crt", work / "leaf.key"
        srl, bundle = work / "ca.srl", work / "bundle.crt"
        ext.write_text(
            "basicConstraints = critical, CA:FALSE\n"
            "keyUsage = critical, digitalSignature\n"
            "extendedKeyUsage = serverAuth\n"
            f"subjectAltName = {san}\n"
            "authorityKeyIdentifier = keyid, issuer\n"
            "subjectKeyIdentifier = hash\n"
        )
        run("openssl", "req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
            "-subj", subject, "-keyout", leaf_key, "-out", csr, capture=True)
        run("openssl", "x509", "-req", "-in", csr, "-CA", ca_cert, "-CAkey", ca_key,
            "-CAcreateserial", "-CAserial", srl, "-sha256", "-days", str(days),
            "-extfile", ext, "-out", leaf_cert, capture=True)
        bundle.write_text(leaf_cert.read_text() + ca_cert.read_text())
        for path in (bundle, leaf_key):
            path.chmod(0o600)
        bundle.replace(out_cert)
        leaf_key.replace(out_key)


def local_irc_tls(leaf=False, ca_dir=None):
    """Keep a server certificate for the TLS loopback listener and trust it in Stargate."""
    target = INPUTS / "irc-tls"
    if ca_dir is not None:
        ca_cert, ca_key = local_demo_ca(ca_dir)
        if target.exists():
            require((target / "cert.pem").is_file() and (target / "key.pem").is_file(),
                    "Local IRC TLS needs both its saved certificate and key.")
            if cert_chains_to_ca(target / "cert.pem", target / "key.pem", ca_cert):
                return
            issue_local_demo_leaf(ca_cert, ca_key, target / "cert.pem", target / "key.pem",
                                  "/CN=127.0.0.1", "IP:127.0.0.1")
            return
        with tempfile.TemporaryDirectory(prefix="irc-tls-", dir=INPUTS) as scratch:
            source = Path(scratch) / "tls"
            source.mkdir(mode=0o700)
            issue_local_demo_leaf(ca_cert, ca_key, source / "cert.pem", source / "key.pem",
                                  "/CN=127.0.0.1", "IP:127.0.0.1")
            source.rename(target)
        return
    if target.exists():
        require((target / "cert.pem").is_file() and (target / "key.pem").is_file(),
                "Local IRC TLS needs both its saved certificate and key.")
        return
    with tempfile.TemporaryDirectory(prefix="irc-tls-", dir=INPUTS) as scratch:
        source = Path(scratch) / "tls"
        source.mkdir(mode=0o700)
        extensions = ["-addext", "basicConstraints=critical,CA:FALSE"] if leaf else []
        run("openssl", "req", "-x509", "-newkey", "rsa:3072", "-nodes", "-sha256", "-days", "3650",
            "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", *extensions,
            "-out", source / "cert.pem", "-keyout", source / "key.pem", capture=True)
        (source / "key.pem").chmod(0o600)
        source.rename(target)


@dataclass(frozen=True)
class Preflight:
    """Checked inputs and their plan; a real run also has a prepared installer handoff."""
    prepared: runtime.PreparedInstall | None
    plan: runtime.PlanResult
    config: dict
    private: dict
    file_paths: dict  # Paths submitted to prepare, under inputs or a path of the operator's.
    inputs: Path  # INPUTS when it was checked
    store: Secrets
    hook: dict
    api_mode: "ApiMode | None"  # The API on this VM's mode, decided once (select), which api_up writes.


def guard_engineer_grant():
    """Under the installer lock, keep a grant only for this fleet's verified Engineer."""
    try:
        # Setup already holds its own lock. Exclude renders between identity lookup and any revoke.
        with installer_lock():
            engineer_install.guard_existing(runtime.STATE)
    except runtime.Invalid as error:
        raise SetupError(str(error)) from None


def prove_sudo_inclusion(cfg):
    """For an enabled Engineer, prove under the installer lock that sudo's policy includes its drop-in directory,
    with the installed rule or a comment-only probe, before a real run publishes inputs, applies isolation or
    migrates the API. The installer takes that lock itself when it supplies missing tools."""
    if not engineer_install.enabled(cfg.get("engineer") or {}):
        return
    try:
        if engineer_install.needs_sudo():
            run(INSTALLER / "install.sh", "prepare-engineer-sudo")
        else:
            with installer_lock():
                engineer_install.check_sudo()
    except runtime.Invalid as error:
        raise SetupError(str(error)) from None



def installer_lock():
    return setup_inputs.lock(INSTALLER_LOCK, lambda: say("waiting for the fleet installer"))


def installer_plan(config, secrets, staged, *, secrets_dir=None, audit=None, quiet=False):
    with tempfile.TemporaryDirectory(prefix="subspace-plan-result-") as temporary:
        result = Path(temporary) / "plan.json"
        args = ["--dry-run", "--config", config, "--secrets", secrets, "--stargate-checkout", staged.path,
                "--plan-result", result, "--bootstrap-preview", PAYLOAD]
        if secrets_dir:
            args += ["--secrets-dir", secrets_dir]
        if audit:
            args += ["--audit-identity", audit]
        say("running the fleet installer (dry run)")
        run(INSTALLER / "install.sh", *args, capture=quiet)
        return runtime.PlanResult.parse(json.loads(result.read_text()))


def installer_prepare(config, secrets, staged, output, *, installed_baseline, secrets_dir=None, audit=None,
                      quiet=False, demo=False, irc_checkout=None):
    """Prepare the run with explicit inputs, and read the private handoff; irc_checkout is setup's local IRC
    checkout (irc_source); installed_baseline, setup's capture of the installed inputs before it read them
    (Scratch.capture_installed), which prepare's own baseline must equal: a real run always has one, and prepare
    fails without it."""
    args = ["prepare-stargate", staged.path, output, "--config", config, "--secrets", secrets,
            "--installed-baseline", installed_baseline]
    if secrets_dir:
        args += ["--secrets-dir", secrets_dir]
    if irc_checkout:
        args += ["--irc-checkout", irc_checkout]
    if audit:
        args += ["--audit-identity", audit]
    if demo:
        args.append("--defer-demo-overlay-user")
    say("preparing the fleet installer inputs and Stargate generation")
    run(INSTALLER / "install.sh", *args, capture=quiet)
    handoff = runtime.PreparedInstall.parse(output)
    require(handoff.source.pin() == staged.pin(), "The prepared Stargate pin differs from the checked source.")
    return handoff


def installer_apply(prepared, late, cutover):
    """Apply the prepared install, giving it only the values the local API produced after prepare, under the
    installer lock cutover holds. Once the new gateway is active, a later failure of the apply is a
    PostActivationError: the run is retried, never rolled back."""
    args = ["apply-prepared", prepared.directory]
    if late:
        runtime.write_private(prepared.late_path, json.dumps(late).encode())
        args.append(prepared.late_path)
    say("applying the prepared fleet installation")
    with deferred_interrupts() as interrupts:
        # Once the child may be running, require its own status before restoring anything.
        cutover.restore_revocations = False
        try:
            code = run_to_completion(INSTALLER / "install.sh", *args, pass_fds=(cutover.fd,),
                                     env={**os.environ, "SUBSPACE_INSTALL_LOCK_FD": str(cutover.fd)})
        except SetupError as error:
            outcome = ApplyOutcome(error, not isinstance(error, (PostActivationError, CleanupIncompleteError)))
        except BaseException as error:
            # Without the installer's own status, its cleanup's outcome is unknown: nothing is restored.
            failure = CleanupIncompleteError(
                f"install.sh apply-prepared could not be followed to its end ({type(error).__name__}), so its "
                "cleanup is unconfirmed and the metadata revocations stay in place. Check the fleet's gateway units "
                "with systemctl, then run setup again.")
            failure.__cause__ = error
            outcome = ApplyOutcome(failure)
        else:
            outcome = apply_outcome(code)
        cutover.restore_revocations = outcome.restores_revocations
    if interrupts:
        with contextlib.suppress(KeyboardInterrupt):
            say("interrupted: setup acts on it now that the fleet installer has finished and its outcome is known")
        if outcome.error is None:
            raise PostActivationError("Interrupted once the new Stargate gateway was active: setup stops here and "
                                      "nothing was rolled back. Run setup again to finish.")
    if outcome.error is not None:
        raise outcome.error


@dataclass(frozen=True)
class ApplyOutcome:
    error: SetupError | None = None
    restores_revocations: bool = False


def apply_outcome(code):
    """Classify the installer's status. Only a confirmed pre-activation failure restores revocations."""
    if code == runtime.POST_ACTIVATION_EXIT:
        return ApplyOutcome(PostActivationError("The new Stargate gateway is active, but a later step of the fleet "
                                                "installer failed (see above). Run setup again to finish; nothing "
                                                "was rolled back."))
    if code == runtime.CLEANUP_INCOMPLETE_EXIT:
        return ApplyOutcome(CleanupIncompleteError(
            "install.sh apply-prepared failed. Candidate gateway settings may still be on disk or running, "
            "so metadata revocations stay in place. Check for running candidates. Stop them with systemctl "
            "if needed, then run setup again."))
    if isinstance(code, int) and code < 0:
        return ApplyOutcome(CleanupIncompleteError(
            f"install.sh apply-prepared was killed (status {code}), so its outcome is unknown and the metadata "
            "revocations stay in place. Check the fleet's gateway units, then run setup again."))
    if code:
        return ApplyOutcome(SetupError(f"install.sh apply-prepared failed with exit code {code}."), True)
    return ApplyOutcome()


@contextlib.contextmanager
def installer_inputs(config, private, before):
    """Write config and private to a private scratch folder, with their secrets directory, for the installer's
    check before setup changes the API or database (before), and yield their paths."""
    with tempfile.TemporaryDirectory(prefix="subspace-setup-check-") as scratch:
        config_path = Path(scratch) / FLEET_CONFIG
        secrets_path = Path(scratch) / FLEET_SECRETS
        write_json(config_path, config)
        write_json(secrets_path, private)
        secrets_dir = planned_secrets(config, Path(scratch))
        say(f"checking the fleet's configuration before {before}")
        yield config_path, secrets_path, secrets_dir


def planned_secrets(config, scratch):
    """The secrets directory a dry run checks. A local API issues the real enrolment token only after its fleet
    is registered, and setup creates the local demo API's certificate only on the real run."""
    source = INPUTS / "fleet.secrets"
    demo_tls = (LOCAL_DEMO_SITE in config.get("sites", [])
                and not all((source / runtime.web.SECRETS / name).is_file() for name in LOCAL_DEMO_API_TLS))
    if not local_signed_api(config) and not demo_tls:
        return source if source.is_dir() else None
    planned = scratch / "planned-secrets"
    if source.is_dir():
        shutil.copytree(source, planned, symlinks=True)
    else:
        planned.mkdir(mode=0o700)
    if local_signed_api(config):
        token = planned / runtime.ENROLMENT_TOKEN
        if not token.exists() and not token.is_symlink():
            write_private(token, runtime.PLANNED_ENROLMENT_TOKEN + "\n")
    if demo_tls:
        local_demo_api_tls(planned / runtime.web.SECRETS)
    return planned


def stargate_request(repo_override, ref_override, prior_source):
    try:
        if repo_override is None:
            require(isinstance(prior_source, dict), "The Stargate source settings must be an object.")
            label = "Stargate source"
            repo = prior_source.get("repo", runtime.STARGATE_REPO)
            ref = prior_source.get("ref") if ref_override is None else ref_override
        else:
            label = "--stargate-repo"
            repo, ref = repo_override, ref_override
            if ref is None and isinstance(prior_source, dict):
                try:
                    prior_repo = runtime.stargate_repo(prior_source.get("repo", runtime.STARGATE_REPO), "Stargate source")
                except runtime.Invalid:
                    prior_repo = None  # A broken declaration can be replaced, but cannot supply a pin.
                if prior_repo is not None and runtime.stargate_repo(repo, label) == prior_repo:
                    ref = prior_source.get("ref")

        repo = runtime.stargate_repo(repo, label)
        if ref in (None, "latest"):
            require(runtime.is_public_stargate(repo), f"Stargate repository {repo} requires --stargate-ref <full SHA>; "
                    "latest is public-only.")
            return stargate_source.StargateRequest(repo, None)
        pin = runtime.stargate_source({"repo": repo, "ref": ref}, "", label, ref_label="--stargate-ref <full SHA>")
        return stargate_source.StargateRequest(**pin)
    except runtime.Invalid as error:
        raise SetupError(str(error)) from None


def resolve_stargate(request):
    """The choice a request makes: a pinned commit (a StargatePin), whose release is looked up when it is staged
    (stage_pin), or the latest release (a StargateSelection, with its tag)."""
    if request.ref is not None:
        return stargate_source.StargatePin(request.repo, request.ref)
    release, ref = latest_stargate()
    return stargate_source.StargateSelection(request.repo, ref, release)


def dispatch_uses_api(answers):
    return bool(answers.get("agentDispatch") or answers.get("decisionOutcomeDms"))


def mints_dispatch_token(answers, registration):
    """Whether a run mints the rear admiral a development token for agent dispatch, by its ApiMode's registration:
    only through development sign-in, and only without decision outcome DMs, whose signing socket dispatch then
    shares. A paired fleet's dispatch always signs as the enrolled rear admiral."""
    return (registration == "development" and bool(answers.get("agentDispatch"))
            and not answers.get("decisionOutcomeDms"))


def new_fleet(saved):
    return not saved and not (INPUTS / "fleet.json").exists() and not (FLEET_ETC / "fleet.json").exists()


def normalise_irc_host(host):
    return host.lower() if isinstance(host, str) else host


def same_remote_irc(answers, saved, installed):
    """Compare the selected IRC connection to the effective settings of the last install."""
    prior = installed.get("irc") or {}
    previous_auth = (prior.get("auth", "certificate") if prior.get("mode") == "remote"
                     else saved.get("ircAuth", "password"))
    return (prior.get("mode", saved.get("irc")) == "remote"
            and normalise_irc_host(prior.get("host", saved.get("ircHost"))) == normalise_irc_host(answers.get("ircHost"))
            and prior.get("port", saved.get("ircPort", IRC_TLS)) == answers.get("ircPort")
            and previous_auth == answers.get("ircAuth"))


def planned_dispatch(answers, previous, api):
    dispatch = dict(previous.get("agentDispatch") or {})
    dispatch.pop("decisionOutcomeDms", None)
    dispatch.update({key: answers[key] for key in ("assignmentRequests", "readyOffers", "commentReplyWake")
                     if key in answers})
    if answers.get("decisionOutcomeDms") and (api or {}).get("enrolment"):
        dispatch["decisionOutcomeDms"] = True
    if dispatch or answers.get("agentDispatch"):
        dispatch["enabled"] = bool(answers.get("agentDispatch") and api)
    return dispatch


def configure_decision_outcome_dms(answers, rear, features, mode):
    """Apply local eligibility, with the run's ApiMode (mode); the shared capability check resolves the automatic
    preference."""
    outcome = answers["decisionOutcomeMode"]
    answers.pop("decisionOutcomeDms", None)
    if outcome == "off" or (outcome == "auto" and answers.get("irc") != "local"):
        return
    api = planned_api_block(answers, mode)
    supported = (answers["api"] and not answers.get("apiUrl") and local_signed_api({"api": api})
                 and (PAYLOAD / "subspace-api/src/decision-outcomes.ts").is_file())
    if not supported:
        require(outcome == "auto", "Decision outcome DMs need the bundled Subspace API and signed officer access. "
                "Use the local API with signed access, or pass --no-decision-outcome-dms.")
        return
    previous = read_json(INPUTS / "fleet.json", {})
    if rear_harness_type(rear, previous) != "opencode":
        require(outcome == "auto",
                "Decision outcome DMs need an OpenCode rear admiral. Pass --no-decision-outcome-dms to opt out.")
        return
    dispatch = planned_dispatch(answers, previous, api)
    if outcome == "auto" and not runtime.decision_dms_supported(features, dispatch, signed=True):
        say("Leaving decision outcome DMs off: this Stargate lacks compatible decision DMs or morning summary support.")
        return
    answers["decisionOutcomeDms"] = True


def rear_harness_type(rear, previous=None):
    # The installed fleet's harness types stay in effect when setup changes models or effort.
    if previous is None:
        previous = read_json(INPUTS / "fleet.json", {})
    harness = previous.get("harness") or {}
    officer = previous.get("rearAdmiral") or {}
    role_type = (harness.get("rearAdmiral") or {}).get("type", harness.get("type", "opencode"))
    return (officer.get("harness") or {}).get("type", role_type) if officer.get("id") == rear else role_type


def configure_hosted_channel_status(answers, config, features):
    """Default to briefings only when the chosen gateway and hosted API can publish them."""
    api = config.get("api") or {}
    requested = answers.get("channelStatus")
    saved = api.get("channelStatus")
    if saved is False or requested is False:
        return
    if not answers.get("apiUrl") or not api.get("enrolment"):
        require(requested is None, "--channel-status needs a hosted Subspace API with signed officer access.")
        return
    status = dict(saved or {})
    automatic = requested is None and (saved is None or status.get("automatic") is True)
    if not automatic and status.get("enabled") is False:
        return
    status.pop("enabled", None)
    if automatic:
        status["automatic"] = True
        status.setdefault("fleet", None)

    dispatch = config.get("agentDispatch") or {}
    checked_api = fleet_sections.api_config({**api, "channelStatus": status})
    checked_status = runtime.bind_channel_status(checked_api, dispatch, config["slug"])
    requirements = runtime.channel_status_requirements(checked_status, dispatch)
    inherited = (config.get("harness") or {}).get("type", "opencode")
    officers = [config["rearAdmiral"], *config["captains"]]
    shared = all(isinstance(harness := person.get("harness", {}), dict)
                 and harness.get("type", inherited) == "opencode" for person in officers)
    reason = None
    if not shared:
        reason = "every officer must use the shared OpenCode gateway"
    elif any(required and not features.has(feature) for required, feature, _, _ in requirements):
        reason = "channel status needs a compatible Stargate pin"
    elif not answers.get("channelStatusSupported"):
        reason = "the hosted API must advertise signed channel status reconciliation"
    if reason:
        require(automatic, f"Cannot enable channel status: {reason}. Pass --no-channel-status to keep it off.")
        if saved is not None:
            api["channelStatus"] = {**status, "enabled": False}
        say(f"Leaving channel status off: {reason}.")
        return
    api["channelStatus"] = status
    if saved is None or saved.get("enabled") is False:
        say("Channel status is on for this hosted fleet.")


def monitoring_credentials(answers, watches):
    if not watches:
        return {}
    if path := answers.get("incidentMonitoringSecrets"):
        raw = secret_file(path, "--incident-monitoring-secrets", "monitoring credentials")
        try:
            values = json.loads(raw)
        except ValueError:
            raise SetupError("The monitoring credentials file must contain a JSON object.") from None
    else:
        installed = INPUTS / FLEET_SECRETS
        guarded(installed)
        values = runtime.read_json(installed, private=True).get("incidentMonitoringEnv", {}) if installed.is_file() else {}
    return runtime.incident_monitoring_environment(watches, values)


def run_inputs(answers, members, secret_store, stargate: stargate_source.StagedStargate, irc_ref, api_block=None,
               stargate_api=False, token="", history=None, dispatch_token="", *, hook, irc_derived=False):
    """The fleet installer's inputs, fleet.json and its secrets, as a run writes them."""
    config = fleet_config(answers, members, irc_ref, stargate.pin(), api_block, stargate_api, history, hook=hook,
                          irc_derived=irc_derived)
    admin_token = "" if local_signed_api(config) else token
    private = fleet_secrets(secret_store, members, answers["admin"], admin_token, answers["irc"] == "local",
                            certificates=answers.get("ircAuth") == "certificate",
                            dispatch_token=dispatch_token if api_block else "")
    if values := monitoring_credentials(answers, config.get("incidentMonitoring", [])):
        private["incidentMonitoringEnv"] = values
    if history:
        private["ircHistoryPassword"] = secret_store.password("ergo-history")
    if answers.get("agentsviewDatabaseUrlFile"):
        private["agentsviewDatabaseUrl"], private["agentsviewReaderUrl"] = agentsview_external_urls(answers)
    elif managed_agentsview(answers):
        private["agentsviewDatabaseUrl"] = runtime.agentsview.managed_url(secret_store.password("agentsview-postgres"))
        private["agentsviewReaderUrl"] = runtime.agentsview.managed_url(secret_store.password("agentsview-reader"), reader=True)
    return config, private


def planned_run_inputs(answers, members, secret_store, stargate: stargate_source.StagedStargate, *, stargate_api,
                       hook, mode, irc_ref=None, real=False, irc_derived=False):
    """The inputs a real run writes, as far as is known before the API runs, for the installer's check: the
    API settings it will have (planned_api_block, from the run's ApiMode, mode) and its Fleet API choice, with
    stand-ins for the tokens it will get."""
    block = planned_api_block(answers, mode)
    minted = mode is not None and mints_dispatch_token(answers, mode.registration)
    dispatch = runtime.PLANNED_TOKENS["rearAdmiralApiToken"] if minted else ""
    history = (irc_history_settings() if real and answers["api"] and answers["irc"] == "local"
               and not external_database(answers) else None)
    return run_inputs(answers, members, secret_store, stargate, irc_ref or hashlib.sha1(b"dry-run").hexdigest(), block,
                      stargate_api, runtime.PLANNED_TOKENS["apiToken"] if block else "", history=history,
                      dispatch_token=dispatch, hook=hook, irc_derived=irc_derived)


def finished_inputs(checked, late):
    """Setup's saved inputs: the completed stage's inputs re-rooted on the live setup inputs."""
    try:
        config, private, _ = runtime.completed_inputs(checked.prepared, late)
    except runtime.Invalid as error:
        raise SetupError(str(error)) from None

    def live_path(file):
        submitted = Path(checked.file_paths[file.key])
        return INPUTS / submitted.relative_to(checked.inputs) if submitted.is_relative_to(checked.inputs) else submitted

    return runtime.rebase_submitted(config, live_path), private


def registration_inputs(checked, late):
    """Registration uses a partial overlay: it obtains credentials not yet available for final apply."""
    try:
        config, private, _ = runtime.apply_late(checked.config, checked.private, checked.prepared.extra(), late)
    except runtime.Invalid as error:
        raise SetupError(str(error)) from None
    return config, private


def late_values(api, private, token, dispatch_token="", enrolment=None):
    """What the local API produced after prepare: its initiatives, tokens and enrolment grant. Nothing else crosses
    into the prepared install."""
    if api is None:
        return {}
    late = {"initiatives": api["initiatives"]}
    late.update((key, value) for key, value in (("apiToken", token), ("rearAdmiralApiToken", dispatch_token))
                if value and key in private)
    if enrolment:
        late["enrolmentToken"] = enrolment
    return late


class Scratch:
    """A run's private scratch folder and what it keeps there, each named here only."""

    def __init__(self, root):
        self.root = Path(root)
        self.inputs, self.stargate, self.irc_checkout, self.candidate, self.bundles, self.revocations, \
            self.installed = (self.root / name for name in ("inputs", "stargate", "irc-source", "candidate",
                                                            "rename-bundles", "metadata-revocations.nft",
                                                            "installed-baseline.json"))

    def capture_installed(self):
        """Record the installed inputs (runtime.installed_inputs) before setup reads any of them: prepare's own
        baseline must be the same, so a change in between is refused (runtime.prepare_baseline)."""
        write_private(self.installed, json.dumps(runtime.installed_inputs()))


def select(answers, members, *, real, scratch, renaming=False):
    """Stage the selected source in the run's scratch, then plan or prepare this run's inputs against it."""
    stargate = stage_selected(answers["stargateRequest"], directory=scratch.stargate)
    features = runtime.stargate_features(stargate.path)
    say(f"installing {stargate.describe()} from {stargate.repo}")
    mode = api_mode(answers)
    configure_decision_outcome_dms(answers, members[0]["id"], features, mode)
    store = Secrets(answers["slug"], answers.get("keyVault") if real else None, defer=True)
    hook = planned_irc_hook(answers, mode)
    if hook:
        irc_hook_files(hook, store)
    irc_checkout = scratch.irc_checkout if real and answers["irc"] == "local" else None
    irc_ref = irc_source(irc_checkout) if irc_checkout else None
    irc_derived = answers["irc"] == "local" and fleet_sections.irc_payload_problem(PAYLOAD / "subspace-irc") is None
    config, private = planned_run_inputs(answers, members, store, stargate, irc_ref=irc_ref, real=real,
                                         irc_derived=irc_derived,
                                         stargate_api=fleet_api_choice(answers["stargateApi"], stargate, features),
                                         hook=hook, mode=mode)
    configure_hosted_channel_status(answers, config, features)
    before, audit = ("the rename changes anything", "installed") if renaming else ("the API changes", None)
    paths = {file.key: file.block[file.key] for file in runtime.prepared_file_paths(config)}
    with installer_inputs(config, private, before) as (config_path, secrets_path, secrets_dir):
        args = config_path, secrets_path, stargate
        options = dict(secrets_dir=secrets_dir, audit=audit, quiet=renaming)
        try:
            if real:
                prepared = installer_prepare(*args, scratch.candidate, **options,
                                             demo=answers.get("localDemo", False), irc_checkout=irc_checkout,
                                             installed_baseline=scratch.installed)
                return Preflight(prepared, prepared.plan, prepared.config(), prepared.secrets(), paths, INPUTS,
                                 store, hook, mode)
            return Preflight(None, installer_plan(*args, **options), config, private, paths, INPUTS, store, hook,
                             mode)
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            raise SetupError("The fleet installer did not produce a valid plan and Stargate handoff: "
                             f"{error}") from None


def installed_features():
    try:
        return runtime.stargate_features(runtime.applied_stargate())
    except runtime.Invalid as error:
        raise SetupError(str(error)) from None


FLEET_API_OFF = ("the Subspace API records no Fleet API address for this fleet and Fleet Console has nothing to "
                 "reach. Pass a --stargate-ref that has it, or --stargate-api off to say so.")


def fleet_api_choice(setting, stargate, features):
    """Enable the Fleet API only when requested and present in the selected checkout."""
    if setting == "off":
        return False
    found = features.has("fleet_api")
    label = stargate.describe()
    require(found or setting != "on", f"--stargate-api on, but {label} has no Fleet API. "
            "Pass --stargate-api off, or a --stargate-ref that has it (v0.40.0 or later).")
    say(f"{label} has its Fleet API; it is on" if found else f"NOTE: {label} has no Fleet API, so it stays off: {FLEET_API_OFF}")
    return found


# Subspace API ----------------------------------------------------------------

def compose(*args, capture=False, check=True, env=None, input_text=None):
    api_env = INPUTS / "api.env"
    if api_env.is_file() and signed_api_header(api_env.read_text()):
        # Compose gives the caller's environment precedence over --env-file.
        env = {**(os.environ if env is None else env), "AGENT_TOKEN_AUDIENCE": local_api_origin()}
    # Docker Compose passes its standard input to 'exec' and 'run' commands, which would otherwise read on from
    # setup's own, so it gets none unless it has input of its own.
    return run(*compose_command(*args), capture=capture, check=check, env=env, input_text=input_text,
               keep_stdin=False)


def compose_command(*args):
    return ["docker", "compose", "--project-name", API_PROJECT, "--project-directory", API_DIR, "--env-file",
            INPUTS / "api.env", "-f", API_DIR / "compose.yaml", "-f", INPUTS / "api.override.yaml", *args]


def api_script_as_root(*args):
    """compose's arguments for one of the API's scripts, run as root in its container."""
    return ("exec", "-u", "0", "-T", "api", "bun", "run", "--silent", *args)


def owner_invite_command(answers):
    """The command, as root on this VM, that gives a paired fleet's owner a new invite and revokes the last."""
    return shlex.join(["sudo", *map(str, compose_command(*api_script_as_root("auth:owner", answers["organisation"])))])


def loopback_irc_host(host):
    if host.lower().rstrip(".").split(".")[-1] == "localhost":
        return True
    try:
        address = ip_address(host.strip("[]"))
    except ValueError:
        try:
            address = ip_address(socket.inet_aton(host))
        except OSError:
            return False
    return (getattr(address, "ipv4_mapped", None) or address).is_loopback


def hosted_api(args, answers, saved):
    """A Subspace API on another host (--api-url): kept on later runs, exclusive of an API on this VM, and never
    switched to from one without --switch-to-hosted-api."""
    if args.api_url is None:
        require(not args.api_enrolment_token_file or answers.get("apiUrl"),
                "--api-enrolment-token-file is for a hosted API: pass --api-url too.")
        require(not args.switch_to_hosted_api, "--switch-to-hosted-api goes with --api-url.")
        require(not (answers.get("apiUrl") and args.database_url_file),
                f"This fleet uses the hosted Subspace API at {answers.get('apiUrl')}, so its API has no database "
                "here: leave out --database-url-file.")
        return
    require(args.api_url != "", "setup has no way back from a hosted API to one on this VM: set up a fresh VM.")
    try:
        parts = urlsplit(args.api_url)
        parts.port  # noqa: B018 -- raises ValueError for an invalid port
    except ValueError:
        raise SetupError("--api-url must be the hosted API's origin, such as https://subspace.example.com.") from None
    require(parts.scheme == "https" and parts.hostname and parts.path in ("", "/", "/api", "/api/")
            and not (parts.query or parts.fragment or parts.username or parts.password),
            "--api-url must be the hosted API's HTTPS origin, such as https://subspace.example.com, with no path.")
    require(not args.database_url_file and not args.migrate and not args.database_ca_file,
            "--api-url uses an API on another host, which keeps its own database: leave out --database-url-file, "
            "--database-ca-file and --migrate.")
    require(not args.demo, "Demo data is fictional and never goes into a hosted API: drop --demo.")
    origin = f"https://{parts.netloc.lower()}"
    # The fleet's tracker is in an API on this VM, with its own PostgreSQL or an existing one: switching leaves it.
    tracker = not saved.get("apiUrl") and saved.get("api", True) and (
        saved.get("databaseUrlFile") or (INPUTS / "api.env").is_file())
    require(not tracker or args.switch_to_hosted_api,
            "This fleet's API runs on this VM and keeps its tracker. A hosted API starts without that tracker, and "
            "setup does not move it: pass --switch-to-hosted-api with --api-url to switch anyway, leaving it behind.")
    for key in ("databaseUrlFile", "databaseCaFile"):
        answers.pop(key, None)
    answers["apiUrl"] = origin
    answers["demo"] = False
    answers.setdefault("agentDispatch", False)


def enrolment_token(args, saved):
    """The enrolment token given on this run, read from a root-only file and checked for its form, or None.
    Nothing is written here: store_enrolment_token keeps it once the run's checks have passed. Never printed.

    A run that makes the fleet hosted, a first run or a switch from an API on this VM, needs one: only a fleet
    already saved as hosted has a token from an earlier run."""
    if not args.api_enrolment_token_file:
        require(saved.get("apiUrl"),
                "The first run with --api-url, and a switch to it, need the fleet's enrolment token: pass "
                "--api-enrolment-token-file FILE (an administrator of the hosted API issues it for this fleet).")
        return None
    token = password_file(args.api_enrolment_token_file, "--api-enrolment-token-file", "enrolment token")
    require(re.fullmatch(runtime.ENROLMENT_TOKEN_TEXT, token),
            f"The enrolment token file {args.api_enrolment_token_file} must hold the fleet's enrolment token "
            "(senr1.…) that the hosted API's administrator issued.")
    return token


def store_enrolment_token(token):
    """Keep a token given on this run in the fleet's secrets directory, where the fleet installer takes it from.
    An earlier token stays until a new one replaces it: Stargate reads it only to enrol an officer that has no
    enrolment yet, so an expired one never troubles officers already enrolled."""
    destination = INPUTS / "fleet.secrets" / runtime.ENROLMENT_TOKEN
    destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(destination.parent, 0o700)
    write_private(destination, token + "\n")


class NoRedirect(HTTPRedirectHandler):
    """Refuse a redirect rather than follow it: urllib would send the enrolment token on to the new host."""

    def redirect_request(self, request, _fp, code, _message, headers, _new_url):
        target = urlsplit(headers.get("Location", "")).hostname or "an unnamed host"
        raise SetupError(f"The hosted Subspace API at {urlsplit(request.full_url).scheme}://"
                         f"{urlsplit(request.full_url).netloc} answered with a redirect ({code}) to {target}. Setup "
                         "does not follow it with the enrolment token: pass the API's own origin with --api-url.")


def hosted_api_paths(opener, origin):
    try:
        with opener.open(Request(f"{origin}/openapi.json", headers={"Accept": "application/json"}), timeout=15) as reply:
            paths = json.load(reply).get("paths")
            return paths if isinstance(paths, dict) else {}
    except (HTTPError, URLError, OSError, ValueError, AttributeError, SetupError):
        return {}


def hosted_channel_status(paths):
    try:
        post = paths["/api/v1/fleets/{fleetId}/channel-status/reconcile"]["post"]
        properties = post["requestBody"]["content"]["application/json"]["schema"]["properties"]
    except (KeyError, TypeError):
        return False
    # Older hosted APIs advertise the route but reject the signed renewal and briefing payloads.
    return isinstance(properties, dict) and {
        "expectedOfficerId", "expectedFleetId", "expectedShipId", "intervalMinutes",
        "beginTurn", "operationId", "baseRevision", "workVersion", "audienceVersion", "briefing",
    } <= properties.keys()


def hosted_checks(answers, token):
    """Checks of a hosted API on every run: that it answers (GET /health), and that a token given on this run is
    valid, which means its fleet exists. An enrolment request with an empty body is refused for its body (400)
    only once the token is accepted, and uses nothing. No redirect is followed."""
    origin = answers["apiUrl"]
    opener = build_opener(NoRedirect)
    try:
        with opener.open(Request(f"{origin}/health", headers={"Accept": "application/json"}), timeout=15) as reply:
            healthy = json.load(reply).get("status") == "ok"
    except (HTTPError, URLError, OSError, ValueError):
        healthy = False
    require(healthy, f"The hosted Subspace API at {origin} does not answer GET /health. Check the URL and that this "
            "VM reaches it (outbound HTTPS, and any private network or access proxy).")
    say(f"hosted API: {origin} answers")
    filing = any(watch.get("mode", "file-only") != "observe" for watch in answers.get("incidentMonitoring", []))
    if filing or answers.get("channelStatus") is not False:
        paths = hosted_api_paths(opener, origin)
        filing_path = paths.get("/api/v1/issues/idempotent")
        require(not filing or isinstance(filing_path, dict) and "post" in filing_path,
                "The hosted Subspace API must advertise idempotent issue creation before it can file monitoring issues.")
        answers["channelStatusSupported"] = hosted_channel_status(paths)
    if not token:
        say("hosted API: no enrolment token given on this run, so none is checked. Officers already enrolled keep "
            "working without one; a new officer, or one whose key is replaced, needs a fresh token "
            "(--api-enrolment-token-file).")
        return
    request = Request(f"{origin}/api/v1/agents/enrol", data=b"{}", method="POST", headers={
        "Authorization": f"Bearer {token}", "Content-Type": "application/json", "Accept": "application/json"})
    try:
        with opener.open(request, timeout=15) as reply:
            status, detail = reply.status, ""
    except HTTPError as error:
        status = error.code
        try:
            detail = str(json.load(error).get("detail", ""))[:200]
        except (ValueError, AttributeError):
            detail = ""
    except (URLError, OSError):
        raise SetupError(f"The hosted Subspace API at {origin} did not answer the enrolment check.") from None
    require(status == 400, f"The hosted Subspace API at {origin} refused the enrolment token ({status}"
            + (f": {detail}" if detail else "") + "). Ask its administrator for a new one for this fleet "
            "(POST /api/v1/fleets/<fleet>/enrolment-tokens).")
    say("hosted API: the enrolment token is valid, so its fleet exists (checked without using it)")


# Names -----------------------------------------------------------------------

def hosted_call(origin, token, method, path, body=None):
    """One request to a hosted API under /api/v1 with a bearer token, no redirects followed; errors carry the
    status and the API's detail (ApiError)."""
    data = None if body is None else json.dumps(body).encode()
    request = Request(f"{origin}/api/v1{path}", data=data, method=method, headers={
        "Authorization": f"Bearer {token}", "Accept": "application/json", "Content-Type": "application/json"})
    try:
        with build_opener(NoRedirect).open(request, timeout=30) as response:
            text = response.read().decode()
    except HTTPError as error:
        detail = problem_detail(error)
        error.close()
        raise ApiError(f"The hosted Subspace API returned HTTP {error.code} for {method} {path}.", error.code,
                       detail) from None
    except (URLError, OSError):
        raise SetupError(f"Could not reach the hosted Subspace API at {origin} for {method} {path}.") from None
    return json.loads(text) if text else {}


def officer_records(answers, members):
    """Each officer as the API knows it with this fleet's naming: (rank, agent name, IRC nick, ship)."""
    plain = answers.get("officerNames") == "plain"
    rows = []
    for index, person in enumerate(members):
        rank = "rearAdmiral" if index == 0 else "captain"
        name = person["account"] if plain or index else person["name"]
        rows.append((rank, name, person["account"], None if index == 0 else person["name"]))
    return rows


def stored_enrolment_token():
    path = INPUTS / SECRETS_DIR / runtime.ENROLMENT_TOKEN
    guarded(path)
    try:
        return path.read_text().strip() or None
    except OSError:
        return None


def hosted_name_problems(answers, members, token):
    """With the fleet's enrolment token, ask the hosted API what enrolling each officer would do (POST
    /api/v1/agents/enrol/check), which uses nothing and changes nothing. Returns the refusals; says why when it
    cannot ask."""
    token = token or stored_enrolment_token()
    if not token:
        say("names: no enrolment token, so the hosted API was not asked about the officers' names")
        return []
    agents = [{"name": name, "rank": rank, "ircNick": nick, **({"ship": ship} if ship else {})}
              for rank, name, nick, ship in officer_records(answers, members)]
    try:
        items = hosted_call(answers["apiUrl"], token, "POST", "/agents/enrol/check", {"agents": agents})["items"]
    except ApiError as error:
        if error.status == 404:
            say("names: this hosted API predates POST /api/v1/agents/enrol/check, so it was not asked about the "
                "officers' names; enrolment still refuses a taken name")
        elif error.status == 401:
            say(f"names: the hosted API did not accept the enrolment token ({error.detail or 'refused'}), so it was "
                "not asked about the officers' names. A new officer needs a fresh token "
                "(--api-enrolment-token-file) anyway")
        else:
            raise
        return []
    except (KeyError, TypeError):
        raise SetupError("The hosted Subspace API answered the name check with an unexpected body.") from None
    except SetupError as error:
        say(f"names: {error} The officers' names were not checked; enrolment still refuses a taken name")
        return []
    problems = [f"{item.get('name')}: {item.get('detail')}" for item in items if item.get("outcome") == "refused"]
    if not problems:
        say("names: the hosted API would enrol every officer under its name ("
            + ", ".join(f"{item.get('name')} {item.get('outcome')}" for item in items) + ")")
    return problems


def api_reader(answers):
    """The admin's development token for reading the running API on this VM, signing in only as someone already
    there, or None when that fails."""
    try:
        return api_token(answers, existing_only=True)
    except SetupError:
        return None


def local_name_problems(answers, members, token, own=None):
    """With the API on this VM (an administrator's token): officers whose name or IRC nick another agent, or a
    person as their username, holds. own: {officer ID: nicks its own record may have now}, beside its new nick."""
    if not token:
        say("names: could not sign in to the API on this VM to read its agents; registration still refuses a taken "
            "name")
        return []
    call = lambda method, path, body: api_call(token, method, path, body)  # noqa: E731
    try:
        rows, people = fleet_records.agents(call), fleet_records.usernames(call)
    except SetupError as error:
        say(f"names: could not list the API's agents and people ({error}); registration still refuses a taken name")
        return []
    officers = [(name, nick, {nick, *(own or {}).get(person["id"], ())})
                for (_, name, nick, _), person in zip(officer_records(answers, members), members, strict=True)]
    problems = fleet_records.taken_names(rows, answers["slug"], officers, people)
    if not problems:
        say("names: no other agent or person in the Subspace API on this VM has an officer's name or IRC nick")
    return problems


def irc_name_problems(answers, members, certificates, operator, staged=None, connect_with=()):
    """On a remote IRC server with certificate sign-in: officers whose account NickServ knows as another's.
    An account counts as the officer's own when the officer's certificate (or, during a rename, its new staged
    one) signs in to it. Read-only. Signs in, for a server that admits only signed-in connections, with the
    operator's account when given, else with an officer certificate that already signs in (connect_with: more
    bundles to try, such as the officers' current ones during a rename)."""
    if answers.get("irc") != "remote" or answers.get("ircAuth") != "certificate":
        return []
    host, port, ca = answers["ircHost"], answers["ircPort"], answers.get("ircCa")
    bundles = {person["account"]: path for person in members
               for path in [(staged or {}).get(person["id"]) or (certificates or {}).get(person["account"], (None,))[0]]
               if path and Path(path).is_file()}
    signed_in = {}
    for account, path in bundles.items():
        try:
            signed_in[account] = irc_accounts.check_login(host, port, ca, str(path))
        except irc_accounts.IrcError:
            signed_in[account] = None
    account = operator[2] if operator else None
    client = None if account else next((str(bundles[name]) for name, as_ in signed_in.items() if as_), None)
    for path in connect_with if not (account or client) else ():
        try:
            if Path(path).is_file() and irc_accounts.check_login(host, port, ca, str(path)):
                client = str(path)
                break
        except irc_accounts.IrcError:
            continue
    try:
        taken = irc_accounts.accounts_taken(host, port, ca, [person["account"] for person in members], client, account)
    except irc_accounts.IrcError as error:
        say(f"names: could not ask {host}'s NickServ about the officers' accounts ({error}); registration there still "
            "refuses a taken account")
        return []
    # An account an earlier run registered for this very certificate, and stopped before binding, is the officer's.
    registered = registered_accounts()
    problems = []
    for person in members:
        name = person["account"]
        holder = taken.get(name)
        if not holder:
            continue
        signs_in = (signed_in.get(name) or "").lower() == name.lower()
        fingerprint = registered.get(name) if holder.lower() == name.lower() and not signs_in else None
        if fingerprint and fingerprint != bundle_fingerprint(bundles.get(name)):
            fingerprint = None
        if fingerprint:
            say(f"names: {name} on {host} was registered by an earlier run that stopped before binding its "
                f"certificate; --irc-operator finishes it, or an IRC operator runs: /NS CERT ADD {name} {fingerprint}")
        elif not (holder.lower() == name.lower() and signs_in):
            problems.append(f"{name} is taken on {host}: NickServ knows it as account {holder}, which the officer's "
                            "certificate does not sign in to")
    if not problems:
        say(f"names: {host}'s NickServ has none of the officers' accounts under another owner")
    return problems


def bundle_fingerprint(path):
    """The SHA-256 fingerprint of a certificate bundle's certificate, or None when there is no valid bundle."""
    try:
        return runtime.irc_fingerprint(Path(path).read_text(), str(path)) if path else None
    except (OSError, UnicodeDecodeError, runtime.Invalid):
        return None


def require_names(problems):
    require(not problems, "An officer's name is taken: " + "; ".join(problems) + ". Each officer's name is its IRC "
            "account and its agent name in the Subspace API, which must be unique on the IRC server and in the "
            "API's organisation. Pick another name for that officer (--rear-admiral, --captains), or free the name "
            "there, then run setup again. Nothing was changed.")


def stage_selected(request, *, directory):
    """Check for Git, resolve once and stage the verified source for setup and the installer."""
    try:
        stargate_source.require_git()
        choice = resolve_stargate(request)
        return stargate_source.stage_pin(runtime.APP, choice, directory, runtime.stargate_fetch_hint(choice.repo),
                                         runtime.installed_stargate())
    except runtime.Invalid as error:
        raise SetupError(str(error)) from None


def external_database(answers):
    """Whether the API on this VM uses an existing PostgreSQL (--database-url-file) instead of its own."""
    return bool(answers.get("api") and answers.get("databaseUrlFile"))


def private_database_url(path, option):
    """The existing PostgreSQL's URL, read from a root-only file. Messages name the file, never what it holds."""
    require(isinstance(path, str) and Path(path).is_absolute(),
            f"{option} needs an absolute path to a file on this VM.")
    try:
        info = os.lstat(path)
    except OSError:
        raise SetupError(f"Cannot read the database URL file {path}. Create it as root with mode 0600.") from None
    require(stat.S_ISREG(info.st_mode), f"The database URL file {path} must be a regular file, not a link.")
    require(info.st_uid == SECRET_OWNER and not info.st_mode & 0o077,
            f"The database URL file {path} must be owned by root and private to it: chmod 600 {path}.")
    require(info.st_size <= DATABASE_URL_MAX, f"The database URL file {path} is too large for one URL.")
    try:
        return Path(path).read_text().strip()
    except (OSError, UnicodeDecodeError):
        raise SetupError(f"Cannot read the database URL file {path} as text.") from None


def agentsview_external_urls(answers):
    paths = (answers.get("agentsviewDatabaseUrlFile"), answers.get("agentsviewReaderUrlFile"))
    require(all(paths), "Supply both --agentsview-database-url-file and --agentsview-reader-url-file.")
    writer, reader = (private_database_url(path, option) for path, option in
                      zip(paths, ("--agentsview-database-url-file", "--agentsview-reader-url-file"), strict=True))
    try:
        return runtime.agentsview.postgres_urls(writer, reader)
    except runtime.Invalid as error:
        raise SetupError(str(error)) from None


def managed_agentsview(answers):
    return (answers.get("agentsview", True) and answers.get("irc") == "local" and answers.get("api")
            and not external_database(answers) and not answers.get("agentsviewDatabaseUrlFile"))


def database_url(path):
    """The existing PostgreSQL's URL, read from a root-only file."""
    url = private_database_url(path, "--database-url-file")
    require(DATABASE_URL_TEXT.fullmatch(url),
            f"The database URL file {path} must hold one postgresql:// URL on a single line. Percent-encode "
            "spaces, quotes and other special characters in its user name and password.")
    try:
        parts = urlsplit(url)
        hosts = [parts.hostname] if parts.hostname else parse_qs(parts.query).get("host", [])
        parts.port  # noqa: B018 -- raises ValueError for an invalid port
    except ValueError:
        raise SetupError(f"The database URL in {path} is not a valid URL.") from None
    require(parts.scheme in ("postgres", "postgresql"), f"The database URL in {path} must start with postgresql://.")
    require(hosts and not {host.lower() for host in hosts} & fleet_validate.LOOPBACK_HOSTS,
            f"The database URL in {path} must name the PostgreSQL server's host. Loopback is the API container "
            "itself, not this VM.")
    require(parts.path.strip("/") or parse_qs(parts.query).get("dbname"),
            f"The database URL in {path} must name the database, as in "
            "postgresql://subspace:password@db.example.com:5432/subspace?sslmode=verify-full.")
    require(sslmode(url) in ("", "disable", "allow", "prefer", "require", "verify-ca", "verify-full"),
            f"The database URL in {path} has an sslmode the API does not know: use verify-full.")
    return url


def sslmode(url):
    return (parse_qs(urlsplit(url).query).get("sslmode") or [""])[-1]


def database_tls(url):
    """What the API's PostgreSQL driver makes of the URL's sslmode, in words that do not repeat the URL.

    The driver (@effect/sql-pg) verifies the certificate and host name for require, verify-ca and verify-full
    alike, tries TLS first for prefer and allow, and uses none without an sslmode.
    """
    mode = sslmode(url)
    if mode in ("require", "verify-ca", "verify-full"):
        return f"over TLS, checking the server's certificate and name (sslmode={mode})"
    if mode in ("prefer", "allow"):
        return f"over TLS when the server offers it, else unencrypted (sslmode={mode})"
    return "unencrypted (sslmode=disable)" if mode == "disable" else "unencrypted (the URL has no sslmode)"


def database_ca(path):
    require(Path(path).is_absolute() and Path(path).is_file(),
            "--database-ca-file needs an absolute path to a PEM file on this VM.")
    try:
        text = Path(path).read_text()
    except (OSError, UnicodeDecodeError):
        raise SetupError(f"Cannot read the database CA file {path}.") from None
    require("-----BEGIN CERTIFICATE-----" in text and "PRIVATE KEY" not in text,
            f"The database CA file {path} must hold the server's CA certificate (PEM) and no private key.")


def database_checks(answers, migrate):
    """The dry run's read-only checks of an existing PostgreSQL: that the API's URL connects, which of this API's
    migrations it lacks, and whether the admin setup acts as is already an administrator there. Stops, after
    saying everything it found, when the real run would stop."""
    path = answers["databaseUrlFile"]
    url = database_url(path)
    folder = PAYLOAD / "subspace-api" / "drizzle"
    local = sorted(entry.name for entry in folder.iterdir() if (entry / "migration.sql").is_file()) \
        if folder.is_dir() else []
    lines, problems = [], []
    try:
        connection = postgres_check.Connection(url, answers.get("databaseCaFile"))
        try:
            lines.append(f"database check: connected read-only to the existing PostgreSQL named in {path}, "
                         + ("over TLS" if connection.tls else "unencrypted"))
            applied = postgres_check.applied_migrations(connection)
            standing = postgres_check.administrator(connection, answers["organisation"], answers["adminEmail"]) \
                if applied else "empty"
        finally:
            connection.close()
    except postgres_check.DatabaseError as error:
        raise SetupError(f"The dry run could not check the existing PostgreSQL named in {path}: {error}. The real run "
                         "would stop there too: check the URL, the server's firewall and the role's privileges.") \
            from None
    legacy_folder = folder / "legacy"
    legacy = {entry.name for entry in legacy_folder.iterdir() if (entry / "migration.sql").is_file()} \
        if legacy_folder.is_dir() else set()
    known = set(local) | legacy
    baseline = next((name for name in local if name.endswith("_baseline")), None)
    if baseline and baseline not in applied and applied & legacy:
        local = [*sorted(legacy), *local]
    pending = [name for name in local if name not in applied]
    unknown = applied - known
    if not pending:
        lines.append(f"database check: it has all {len(local)} of this API's migrations")
    elif migrate:
        lines.append(f"database check: it lacks {len(pending)} of this API's {len(local)} migrations, which the real "
                     "run applies (--migrate)")
    else:
        problems.append(f"the database lacks {len(pending)} of this API's {len(local)} migrations: back it up and "
                        "add --migrate")
    if unknown:
        lines.append(f"database check: it has {len(unknown)} migrations this API does not know; it may be newer")
    who = f"{answers['adminEmail']} in the development organisation {answers['organisation']}"
    if standing == "empty":
        lines.append("database check: it has no organisation yet, so the first sign-in creates one with "
                     f"{answers['adminEmail']} as its administrator")
    elif standing == "admin":
        lines.append(f"database check: {who} is an administrator")
    elif standing == "missing":
        problems.append(f"{who} is not in the database, and setup adds no organisation or person to an existing "
                        "one; pass the --organisation and --admin-email of an administrator who is there")
    else:
        problems.append(f"{who} is not an administrator, and only one may register fleets; pass an administrator's "
                        "--admin-email")
    for line in lines:
        say(line)
    require(not problems, "The real run would stop: " + "; ".join(problems) + ".")


def external_plan(answers, migrate):
    """What setup does with an existing PostgreSQL, for the dry run and the real one. Never prints the URL."""
    url = database_url(answers["databaseUrlFile"])
    lines = [
        f"the API runs on this VM against the existing PostgreSQL named in {answers['databaseUrlFile']}, "
        f"{database_tls(url)}; this VM runs no PostgreSQL container and keeps no database volume",
        "migrations: " + ("applied before the API starts (--migrate)" if migrate else
                          "checked before the API starts; setup stops if any are missing, and applies them only "
                          "with --migrate"),
        f"API sign-in: setup acts as {answers['adminEmail']}, who must already be an administrator of the development "
        f"organisation {answers['organisation']} there; it adds no organisation or person unless the database "
        "has none yet",
    ]
    if answers.get("databaseCaFile"):
        lines.append(f"the API trusts the CA in {answers['databaseCaFile']} for that server")
    if sslmode(url) not in ("require", "verify-ca", "verify-full"):
        lines.append("WARNING: the connection can be unencrypted; add sslmode=verify-full to the URL")
    return lines


def paired(answers, environment):
    """Whether setup provisions this fleet as root for workstation pairing (ApiMode.registration "root"): a fleet set
    up for it on its first run (gather) whose API still signs in with pairing alone."""
    providers = {value.strip() for value in environment.get("AUTH_PROVIDERS", "").split(",")}
    return answers.get("signIn") == "pairing" and providers == {"pairing"}


def dev_sign_in(environment):
    """Whether api.env's settings offer development sign-in, which setup uses to act as the admin."""
    providers = [value.strip() for value in environment.get("AUTH_PROVIDERS", "").split(",")]
    return environment.get("ENABLE_DEV_AUTH") == "true" and "dev" in providers


def api_quote_end(quote):
    return re.compile(rf"(?:[^\\{quote}]|\\.)*{quote}", re.DOTALL)


def api_env_assignments(text, *, comments=False):
    """Keep raw Compose dotenv values, including whole quoted multiline assignments."""
    lines = iter(enumerate(text.removeprefix("\ufeff").replace("\r\n", "\n").split("\n"), 1))
    for number, line in lines:
        if not line.strip() or line.lstrip().startswith("#"):
            if comments and line.startswith("#"):
                yield None, line
            continue
        match = API_ENV_ASSIGNMENT.fullmatch(line)
        require(match is not None, f"Invalid api.env assignment at line {number}. The API was not stopped.")
        key, value = match.groups()
        if value is None:
            yield key, None  # Bare names can inherit from Compose's environment.
            continue
        if value.startswith(("'", '"')):
            quote = value[0]
            # Keep escapes, interpolation and comments raw. A delimiter preceded
            # by an escape does not finish the assignment.
            closing = api_quote_end(quote)
            parts = [value]
            segment = value[1:]
            while (end := closing.match(segment)) is None:
                continuation = next(lines, None)
                require(continuation is not None,
                        f"Unterminated api.env value at line {number}. The API was not stopped.")
                # The physical newline consumes any escape at the end of the prior segment.
                segment = continuation[1]
                parts.append(segment)
            trailer = segment[end.end():].lstrip()
            require(not trailer or trailer.startswith("#"),
                    f"Invalid api.env quoted value at line {number}. The API was not stopped.")
            value = "\n".join(parts)
        yield key, value


def api_settings(assignments):
    """Interpret only literal settings used in setup decisions. Leave other Compose expressions untouched."""
    settings = {}
    for key, raw in assignments:
        if raw is not None:
            settings[key] = raw
        elif key in os.environ:
            settings[key] = os.environ[key]
        else:
            settings.setdefault(key, "")
    for key in DEV_AUTH.keys() | {"AGENT_PORT", "AGENT_ORGANISATION", "AGENT_TOKEN_AUDIENCE", "DEVICE_TOKEN_AUDIENCE"}:
        if key not in settings:
            continue
        raw = settings[key]
        if raw.startswith(("'", '"')):
            end = api_quote_end(raw[0]).match(raw, 1)
            require(end is not None, f"Unterminated value for {key} in api.env.")
            value = raw[1:end.end() - 1]
        else:
            value = re.split(r"[ \t]+#", raw, maxsplit=1)[0].strip()
        # Expressions remain operator-owned. Only a listener decision needs
        # proof that the deployment is outside production.
        if not any(c in value for c in ("$", "\\", "\n")):
            settings[key] = value
    return settings


def render_api_env(environment, *, signed, original, pin_port, connection=()):
    """Preserve operator assignment order, including duplicates referenced by later interpolation."""
    previous = api_settings(original)
    owned = {MIGRATION_RETRY_SETTING}
    # Pin a managed listener or an explicit off state. Replaying a custom
    # port expression at a later bare key can change its interpolation.
    if pin_port:
        owned.add("AGENT_PORT")
    # Replace managed settings at their last occurrence. Adding a setting
    # before an existing expression can change its interpolation fallback.
    last = {key: index for index, (key, _) in enumerate(original)}
    # Connection values have always been supplied before operator expressions.
    # Supply missing setup defaults there too, but leave existing operator
    # assignments in their original order.
    leading = set(connection) | ((DEV_AUTH.keys() | {"AGENT_PORT"}) - last.keys())
    pairs = [(key, str(value)) for key, value in environment.items() if key in leading]
    for index, (key, raw) in enumerate(original):
        if key in leading or key not in environment:
            continue
        # Earlier definitions can feed expressions between two assignments.
        if index != last[key] or (key not in owned and previous[key] == environment[key]):
            pairs.append((key, raw))
        else:
            pairs.append((key, str(environment[key])))
    pairs.extend((key, str(value)) for key, value in environment.items() if key not in last and key not in leading)
    rendered = (SIGNED_LOCAL_API + "\n" if signed else "") + "".join(
        f"{key}\n" if value is None else f"{key}={value}\n" for key, value in pairs)
    require(list(api_env_assignments(rendered)) == pairs, "Could not render api.env as complete assignments.")
    return rendered


def signed_api_header(dotenv):
    try:
        return (None, SIGNED_LOCAL_API) in api_env_assignments(dotenv, comments=True)
    except SetupError:
        # Keep diagnostic Compose commands available for a damaged file.
        return SIGNED_LOCAL_API in dotenv.splitlines()



def api_assignments():
    previous = INPUTS / "api.env"
    return tuple(api_env_assignments(previous.read_text())) if previous.exists() else ()


def api_snapshot():
    path = INPUTS / "api.env"
    if not path.exists():
        return (), True
    entries = tuple(api_env_assignments(path.read_text(), comments=True))
    return tuple((key, raw) for key, raw in entries if key is not None), (None, SIGNED_LOCAL_API) in entries


def resolve_api_environment(answers, environment, external, snapshot):
    """api.env as api_up writes it: environment (setup's own settings) over what an earlier run wrote there and
    the operator kept or changed. Returns the settings, whether the agent listener is on and whether officers have
    signed access. A paired fleet's sign-in settings are pairing_setup's where the operator's do not say otherwise,
    and its device token audience and IRC hook (desired_irc_hook) are setup's, from the private network.

    external says the API uses an existing PostgreSQL, whose URL api_up passes in environment.
    """
    original, signed_default = snapshot
    kept = api_settings(original)
    for key in environment:
        kept.pop(key, None)
    if not external:
        # The API's own PostgreSQL: never a URL an earlier run, or anyone, left in api.env, which Compose would
        # prefer to the local database and the image would migrate on start.
        kept.pop("DATABASE_URL", None)
    defaults = pairing_setup.SIGN_IN if answers.get("signIn") == "pairing" else DEV_AUTH
    merged = {**environment, **defaults, "AGENT_PORT": "", **kept}
    network = private_network.Network.parse(answers.get("privateNetwork"))
    root = paired(answers, merged)
    if network and root:
        # Derived on every run, so the API follows a new private name, for which every workstation pairs again
        # (docs/private-access.md); with the network off it stays as it is.
        merged["DEVICE_TOKEN_AUDIENCE"] = network.origin
    if answers.get("localDemo"):
        merged.update(AUTH_PROVIDERS="dev,pairing", ENABLE_DEV_AUTH="true", NODE_ENV="development",
                      DEVICE_TOKEN_AUDIENCE="https://api.subspace.test")
    requested = answers.get("agentListener")
    if requested is True:
        require(dev_sign_in(merged) and merged.get("NODE_ENV") != "production",
                "--agent-listener requires development sign-in outside production.")
        merged["AGENT_PORT"] = AGENT_API_PORT
    elif requested is False:
        merged["AGENT_PORT"] = ""
    organisation = merged.get("AGENT_ORGANISATION", "")
    if (not organisation and merged["AGENT_PORT"]) or re.fullmatch(r"dev:[a-z0-9][a-z0-9-]{0,62}", organisation):
        # The installer's own form follows the fleet's development sign-in organisation.
        merged["AGENT_ORGANISATION"] = f"dev:{answers['organisation']}"
    if not dev_sign_in(merged) and merged.get("AGENT_ORGANISATION", "").startswith("dev:"):
        # The listener answers for development sign-in's organisation and trusts the network as it does:
        # an operator who turns development sign-in off turns it off too.
        merged["AGENT_PORT"] = ""
        merged.pop("AGENT_ORGANISATION", None)
    if str(merged.get("AGENT_PORT")) == str(AGENT_API_PORT):
        require(not any(c in merged.get("NODE_ENV", "") for c in ("$", "\\", "\n")),
                "Use a literal NODE_ENV for the agent listener so setup can check production mode.")
    if merged.get("NODE_ENV") == "production":
        merged["AGENT_PORT"] = ""
    listener = str(merged.get("AGENT_PORT", "")) == str(AGENT_API_PORT)
    if listener:
        effective = {**merged, **{key: os.environ[key] for key in DEV_AUTH if key in os.environ}}
        require(effective["NODE_ENV"] != "production" and dev_sign_in(effective)
                and os.environ.get("AGENT_PORT", str(AGENT_API_PORT)) == str(AGENT_API_PORT),
                "Check development sign-in, NODE_ENV and AGENT_PORT before publishing the managed listener.")
    # A paired fleet's officers always have signed access, as nothing else gives them the API.
    signed = not listener if root else signed_local_access(answers, merged, listener, signed_default)
    if signed:
        audience = merged.get("AGENT_TOKEN_AUDIENCE", "").strip()
        origin = re.escape(local_api_origin())
        # Accept the canonical origin in Compose's quoted or unquoted form, with an optional comment.
        require(not audience or re.fullmatch(rf"""(['"]?){origin}\1(?:\s+#.*)?""", audience),
                "Signed officer access on this VM requires AGENT_TOKEN_AUDIENCE to match the local API origin.")
        merged["AGENT_TOKEN_AUDIENCE"] = local_api_origin()
    return merged, listener, signed


def local_api_origin():
    return f"http://{LOOPBACK}:{API_PORT}"


def local_api_block(answers, initiatives, listener):
    """The fleet installer's api block for the API on this VM, which setup registers with as its admin."""
    block = {"url": local_api_origin(), "initiatives": initiatives}
    if answers.get("vmHost"):
        block["vmHost"] = answers["vmHost"]  # The fleet's record in the API names the VM.
    if listener:
        # Officers get the API's MCP server at the agent listener, as their own agent records.
        block["agentUrl"] = f"http://{LOOPBACK}:{AGENT_API_PORT}"
    return block


def local_signed_api(config):
    api = config.get("api") or {}
    return bool(api.get("enrolment") and urlsplit(api["url"]).hostname == LOOPBACK)


def signed_local_access(answers, environment, listener, signed_default):
    """Default new fleets to signed access and keep earlier operator choices."""
    if listener or not dev_sign_in(environment):
        return False
    return (answers.get("agentListener") is False or signed_default
            or local_signed_api(read_json(INPUTS / "fleet.json", {})))


class ApiMode(NamedTuple):
    """The API on this VM for a run: how setup registers the fleet with it, the agent listener and signed officer
    access, and the whole api.env they come from (environment, resolve_api_environment's), the operator's settings
    included.

    registration is "development": as the admin, through development sign-in; "root": provisioned as root for
    workstation pairing (paired, provision_paired); or "operator": not at all, as the operator registers it."""
    registration: str
    listener: bool
    signed: bool
    environment: dict
    original: tuple
    pin_port: bool
    retry_seconds: int


def api_mode(answers):
    """The ApiMode of this run, or None with no API on this VM, from api.env as preflight reads it: select resolves
    the run's, and planned_private_ingress, before it, checks the same. api_up writes exactly it, with only the
    connection values and secrets it learns then."""
    if not answers.get("api"):
        return None
    snapshot = api_snapshot()
    original, _ = snapshot
    environment, listener, signed = resolve_api_environment(answers, {}, external_database(answers), snapshot)
    retry_seconds = api_migration_retry_seconds(environment)
    environment[MIGRATION_RETRY_SETTING] = str(retry_seconds)
    pin_port = listener or answers.get("agentListener") is False
    render_api_env(environment, signed=signed, original=original, pin_port=pin_port)
    registration = ("development" if dev_sign_in(environment) else "root" if paired(answers, environment)
                    else "operator")
    return ApiMode(registration, listener, signed, environment, original, pin_port, retry_seconds)


def planned_api_block(answers, mode):
    """The api block a real run writes, as far as is known before the API runs: for the dry run, and the check
    before the API changes, so the installer previews the officers' tool policy with the API's MCP tools a real
    run gives them. None when a real run writes none: no API on this VM, or one whose fleet the operator registers.
    mode is the run's ApiMode (api_mode)."""
    if mode is None or mode.registration == "operator":
        return None
    block = local_api_block(answers, [answers["initiativeId"]] if answers.get("initiativeId") else [], mode.listener)
    if mode.signed:
        block["enrolment"] = True
    return block


def replace_tree(source, target, *ignored):
    """Copy source to target through a staging folder beside it, replacing what an earlier run left. The copy is
    readable by every account and writable by its owner alone (a+rX,go-w): a container's own user reads it, whatever
    modes the workstation's checkout had. A symbolic link is refused, never followed into a file it would publish."""
    if source.is_symlink():
        raise SetupError(f"{source} is a symbolic link: publish a real directory only.")
    staging = target.with_name(target.name + ".new")
    shutil.rmtree(staging, ignore_errors=True)
    shutil.copytree(source, staging, symlinks=True, ignore=shutil.ignore_patterns(*ignored))
    links = [Path(folder, name) for folder, dirs, files in os.walk(staging) for name in dirs + files
             if Path(folder, name).is_symlink()]
    if links:
        shutil.rmtree(staging)
        raise SetupError(f"{source} holds a symbolic link, {links[0].relative_to(staging)}: "
                         "publish regular files only.")
    run("chmod", "-R", "a-s,a+rX,go-w", staging)
    shutil.rmtree(target, ignore_errors=True)
    staging.rename(target)


def api_migration_retry_seconds(environment):
    # Compose gives the process environment precedence over api.env. A blank
    # value uses the Compose default; write the validated decimal to api.env.
    if MIGRATION_RETRY_SETTING in os.environ:
        value = os.environ[MIGRATION_RETRY_SETTING]
    else:
        raw = environment.get(MIGRATION_RETRY_SETTING, "")
        if raw.startswith(("'", '"')):
            end = api_quote_end(raw[0]).match(raw, 1)
            require(end is not None, f"Unterminated {MIGRATION_RETRY_SETTING} in api.env.")
            value = raw[1:end.end() - 1]
        else:
            value = re.split(r"[ \t]+#", raw, maxsplit=1)[0].strip()
    value = value or str(DEFAULT_MIGRATION_RETRY_SECONDS)
    require(re.fullmatch(r"[1-9][0-9]{0,3}", value) and int(value) <= 1800,
            f"Invalid PostgreSQL migration configuration: {MIGRATION_RETRY_SETTING} must be an integer from 1 to 1800. The API was not stopped.")
    return int(value)


def api_up(answers, secret_store, hook, mode, migrate=False):
    """Start the API on this VM with the api.env of the run's ApiMode (mode, select's), never api.env reread now,
    overlaid with only setup's connection values and secrets, and its IRC hook."""
    retry_seconds = mode.retry_seconds
    source = PAYLOAD / "subspace-api"
    require((source / "compose.yaml").is_file(), "The payload has no subspace-api/compose.yaml.")
    web = PAYLOAD / "subspace-web"
    require((web / "package.json").is_file(), "The payload has no subspace-web/package.json, the web app the API "
            "image builds. Run the installer from a complete checkout.")
    API_DIR.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
    replace_tree(source, API_DIR, "node_modules", ".data", ".env", "__pycache__")
    # The API image builds the web app from this folder: compose.yaml names it as ../subspace-web.
    replace_tree(web, web_source(), "node_modules", "dist")
    slug = answers["slug"]
    external = database_url(answers["databaseUrlFile"]) if external_database(answers) else None
    connection = {
        # An existing PostgreSQL's URL goes only into this root-only file, single-quoted so Compose takes it
        # literally; the API's own PostgreSQL gets a generated password instead.
        **({"DATABASE_URL": f"'{external}'"} if external else {"POSTGRES_PASSWORD": secret_store.password("postgres")}),
        "API_PORT": API_PORT,
        "DEV_CHANNELS": f"#{slug}-starbase",
        "DEV_IRC_HOST": irc_endpoint(answers)[0],
        "DEV_IRC_PORT": irc_endpoint(answers)[1],
    }
    # Setup's own values first, in their order, over any earlier ones; then the rest of the run's api.env.
    merged = dict(connection)
    merged.update((key, value) for key, value in mode.environment.items() if key not in connection)
    merged[MIGRATION_RETRY_SETTING] = str(retry_seconds)
    listener = mode.listener
    for key in API_IRC_HOOK_SETTINGS:  # The checked hook decision replaces any earlier one.
        merged.pop(key, None)
    merged.update(hook)
    irc_volumes = irc_hook_files(hook, secret_store)
    # Unchanged operator hooks can reference earlier values in the file.
    write_private(INPUTS / "api.env", render_api_env(
        merged, signed=mode.signed, original=mode.original, pin_port=mode.pin_port, connection=connection))
    if external:
        ca = ""
        if answers.get("databaseCaFile"):
            # A CA certificate is public: the API's own user reads this copy through a read-only mount. It lives
            # beside API_DIR, which every run replaces, and is rewritten in place so the mount keeps its file.
            ca = hashlib.sha256(Path(answers["databaseCaFile"]).read_bytes()).hexdigest()
            shutil.copyfile(answers["databaseCaFile"], database_ca_copy())
            os.chmod(database_ca_copy(), 0o644)
        write_private(INPUTS / "api.override.yaml", external_override(listener, ca, irc_volumes))
        external_schema(answers, migrate)
        say("building and starting the Subspace API (loopback only) against the existing PostgreSQL")
        compose("up", "--detach", "--wait", "--wait-timeout", "300", "--build")
        return
    # Give host-side AgentsView loopback access only when it uses this PostgreSQL.
    # The isolation rules also restrict access by local UID.
    # Probes still mark the service healthy early. Leave five minutes for DDL
    # work and a separate margin for dependencies to become ready.
    start_period = retry_seconds + 300
    write_private(INPUTS / "api.override.yaml", "\n".join([
        "services:",
        "  postgres:",
        *([f'    ports: !override ["{LOOPBACK}:{runtime.SUBSPACE_DATABASE_PORT}:5432"]']
          if managed_agentsview(answers) else ["    ports: !reset []"]),
        "    restart: unless-stopped",
        "  api:",
        "    restart: unless-stopped",
        "    healthcheck:",
        f"      start_period: {start_period}s",
        "    ports: !override",
        f'      - "{LOOPBACK}:{API_PORT}:3000"',
        *([f'      - "{LOOPBACK}:{AGENT_API_PORT}:{AGENT_API_PORT}"'] if listener else []),
        *(["    volumes:", *irc_volumes] if irc_volumes else []),
        "",
    ]))
    say("building and starting the Subspace API and PostgreSQL (loopback only)")
    compose("up", "--detach", "--wait", "--wait-timeout", str(start_period + 60), "--build")


def web_source():
    """The web app's sources, beside API_DIR, where the API's compose.yaml finds its `web` build context."""
    return API_DIR.with_name("subspace-web")


def database_ca_copy():
    return API_DIR.with_name("database-ca.pem")


IRC_HOOK_FILES = {"IRC_CREDENTIAL_SECRET_FILE": "credential-secret", "IRC_AUTH_HOOK_TOKEN_FILE": "hook-token"}


def desired_irc_hook(answers, environment, registration):
    """registration: the run's ApiMode.registration. A paired fleet's ("root") is setup's on every run, as the local
    demo's is: its workstations sign in to IRC at the private name (paired_irc_address)."""
    root = registration == "root"
    provider = "pairing" if answers.get("localDemo") or root else "dev"
    servers = [f"{LOOPBACK}:{IRC_PLAIN}", f"{LOOPBACK}:{IRC_TLS}"]
    if root and (advertised := paired_irc_address(answers)):
        servers.append(f"{advertised['host']}:{advertised['port']}")
    managed = {
        **{setting: f"{API_IRC_MOUNT}/{name}" for setting, name in IRC_HOOK_FILES.items()},
        "IRC_AUTH_ORGANISATION": f"{provider}:{answers['organisation']}",
        "IRC_AUTH_SERVERS": ",".join(servers),
    }
    if root:
        return managed if answers.get("irc") == "local" else {}
    configured = {key: environment[key] for key in API_IRC_HOOK_SETTINGS if environment.get(key)}
    offered = environment.get("AUTH_PROVIDERS", "")
    if (answers.get("signIn") == "pairing" and not any(c in offered for c in "$\\\n")
            and "pairing" not in {value.strip() for value in offered.split(",")}
            and all(configured.get(setting) == managed[setting] for setting in IRC_HOOK_FILES)
            and configured.get("IRC_AUTH_ORGANISATION") == f"pairing:{answers['organisation']}"):
        # A fleet setup paired, whose API no longer offers pairing: setup's own pairing hook, exactly as it wrote it,
        # would stop the API starting, so it goes, as a development hook does when a fleet leaves development
        # sign-in. Any other hook is the operator's and stays.
        configured = {}
    if answers.get("irc") == "local" and dev_sign_in(environment):
        if not configured or answers.get("localDemo"):
            return managed
    elif configured == managed:
        return {}
    return configured


def planned_irc_hook(answers, mode):
    """The IRC hook the API on this VM gets, from the run's ApiMode (mode): {} without one."""
    if mode is None:
        return {}
    return desired_irc_hook(answers, mode.environment, mode.registration)


def paired_irc_address(answers):
    """The IRC address the fleet's record gives a paired fleet's workstations, on its private network: TLS at the
    private name, which the proxy relays to Ergo on loopback; None for other fleets, and without one. Officers still
    connect over loopback."""
    network = private_network.Network.parse(answers.get("privateNetwork"))
    if answers.get("signIn") != "pairing" or not network:
        return None
    return {"host": network.name, "port": private_network.PORTS[1], "tls": True}


def irc_hook_files(desired, secret_store):
    """Write the hook files the checked hook settings (desired_irc_hook) name, and return their Compose volume
    lines."""
    directory = INPUTS / "api-irc-auth"
    files = {name: directory / name for setting, name in IRC_HOOK_FILES.items()
             if desired.get(setting) == f"{API_IRC_MOUNT}/{name}"}
    if not files:
        return []

    directory.mkdir(mode=0o700, exist_ok=True)
    set_mode(directory, 0o700)
    for name, path in files.items():
        # Containers run under distinct UIDs, so the files are readable by all; the owner-only host directory
        # protects them.
        if not path.is_file():
            write_private(path, secret_store.password(f"irc-{name}") + "\n", mode=0o444)
        set_mode(path, 0o444)
    return [f"      - {json.dumps(f'{path}:{API_IRC_MOUNT}/{name}:ro')}" for name, path in files.items()]


def external_override(listener, ca, irc_volumes=()):
    """The Compose override for an API that uses an existing PostgreSQL (--database-url-file).

    The postgres service moves to a profile nothing activates, so no container or volume is created for it, and
    the API no longer waits for it. The API starts without migrating (the image's own command migrates first):
    setup checks and applies migrations as a separate step, and only with --migrate (external_schema). The API and
    its agent listener are published on loopback exactly as with the API's own PostgreSQL. ca is the SHA-256 of
    the CA certificate the API trusts for the server, if any: a changed certificate changes the environment, so
    Compose recreates the API, which reads NODE_EXTRA_CA_CERTS only when it starts.
    """
    return "\n".join([
        "services:",
        "  postgres:",
        '    profiles: ["subspace-local-database"]',
        "  api:",
        "    restart: unless-stopped",
        "    depends_on: !reset {}",
        '    command: ["bun", "src/main.ts"]',
        # External migrations run separately before this container starts.
        "    healthcheck:",
        "      start_period: 10s",
        "    ports: !override",
        f'      - "{LOOPBACK}:{API_PORT}:3000"',
        *([f'      - "{LOOPBACK}:{AGENT_API_PORT}:{AGENT_API_PORT}"'] if listener else []),
        *(["    environment:", f"      NODE_EXTRA_CA_CERTS: {DATABASE_CA}", f"      SUBSPACE_DATABASE_CA_SHA256: {ca}"]
          if ca else []),
        *(["    volumes:", *([f'      - "{database_ca_copy()}:{DATABASE_CA}:ro"'] if ca else []), *irc_volumes]
          if ca or irc_volumes else []),
        "",
    ])


def external_schema(answers, migrate):
    """Compare an existing PostgreSQL's migration history with this API's, and migrate it only with --migrate.

    Both run as one-off API containers that publish no port. The check (scripts/migrate.ts --check) changes
    nothing; it exits MIGRATIONS_PENDING when the database lacks migrations, as an empty one does.
    """
    path = answers["databaseUrlFile"]
    compose("build", "api")
    one_off = ("run", "--rm", "--no-deps", "-T", "api", "bun", "scripts/migrate.ts")
    status = compose(*one_off, "--check", check=False)
    if status == MIGRATIONS_PENDING:
        require(migrate, "The existing PostgreSQL lacks database migrations this API needs (see above). Setup "
                "never migrates a database it did not create unless asked: back it up, give the role in "
                f"{path} the privileges the installer README lists ('An existing PostgreSQL'), and run setup "
                "again with --migrate.")
        stop_api_for_migration()
        say("applying the API's database migrations to the existing PostgreSQL (--migrate)")
        migrated = compose(*one_off, "--require-idle", check=False)
        if migrated == MIGRATIONS_LOCK_BUSY:
            raise SetupError("The PostgreSQL migration lock retry budget expired (see above). Let readers, "
                             "backups or vacuum finish, ensure older API writers are stopped, and rerun setup "
                             "with --migrate. Do not change role privileges for a lock timeout.")
        if migrated == MIGRATIONS_INVALID_CONFIGURATION:
            raise SetupError(f"Invalid PostgreSQL migration configuration (see above). Correct {MIGRATION_RETRY_SETTING} and rerun setup with --migrate.")
        if migrated == MIGRATIONS_CLIENTS_PRESENT:
            raise SetupError("The target PostgreSQL still has other client sessions (see above). No database migration "
                             "was run. Stop every API instance on every host and disconnect other clients before rerunning --migrate.")
        if migrated:
            raise SetupError("The migrations failed (see above); a failed schema migration is rolled back. The "
                             f"role in {path} needs CREATE on the database and the right to create and alter "
                             "the API's tables (installer README, 'An existing PostgreSQL').")
    elif status:
        raise SetupError("Could not read the existing PostgreSQL's migration history (see above). Check that this "
                         f"VM reaches the server, the URL in {path} (its sslmode, and --database-ca-file for a "
                         "private CA) and its role's privileges.")
    elif migrate:
        say("the existing PostgreSQL already has every migration this API needs; nothing to apply")


def stop_api_for_migration():
    """Stop the API container and check both host listeners before an external schema write."""
    say("stopping the Subspace API before migrating the existing PostgreSQL")
    try:
        compose("stop", "api")
        output = compose("ps", "--all", "--format", "json", "api", capture=True)
        # Compose versions emit either an array or one JSON object per line.
        containers = json.loads(output) if output.startswith("[") else [json.loads(line) for line in output.splitlines()]
        require(isinstance(containers, list) and all(isinstance(row, dict) and row.get("Service") == "api"
                and row.get("State") in {"created", "exited", "dead"} for row in containers),
                "the API service still has a non-stopped or unrecognised container")
        for _, port, _, _ in web.listening(strict=True):
            require(port not in {API_PORT, AGENT_API_PORT}, f"a TCP listener remains on API port {port}")
    except (SetupError, fleet_validate.Invalid, OSError, ValueError, TypeError) as error:
        raise SetupError(f"Cannot verify that the old API stopped; no database migration was run: {error}.") from None


def api_healthy():
    """Whether the API on this VM answers GET /health, so a dry run can read it without starting it."""
    try:
        with urlopen(Request(f"http://{LOOPBACK}:{API_PORT}/health"), timeout=5) as response:
            return json.load(response).get("status") == "ok"
    except (HTTPError, URLError, OSError, ValueError):
        return False


def dev_auth_enabled():
    """Whether the API still offers development sign-in, which setup uses to act as the admin."""
    environment = api_settings(api_assignments())
    return dev_sign_in(environment)


def agent_listener_enabled():
    """Whether api.env turns the API's agent listener on, on the port the fleet's agents are given."""
    environment = api_settings(api_assignments())
    return environment.get("AGENT_PORT") == str(AGENT_API_PORT)


def api_down():
    """Stop the API and PostgreSQL after a switch to --no-api, keeping their data."""
    if not (INPUTS / "api.env").is_file() or not shutil.which("docker"):
        return
    running = run("docker", "ps", "--quiet", "--filter", f"label=com.docker.compose.project={API_PROJECT}",
                  capture=True, check=False)
    if running:
        say("stopping the Subspace API and PostgreSQL on this VM (--no-api); their data is kept")
        compose("down")


def irc_endpoint(answers):
    """The IRC host and port the desktop uses, which the API records for each fleet."""
    if answers["irc"] == "local":
        return LOOPBACK, IRC_PLAIN
    return answers["ircHost"], answers["ircPort"]


def irc_history_settings():
    return {"database": "postgresql", "host": "postgres", "port": 5432, "user": "ergo", "name": "ergo_history",
            "network": f"{API_PROJECT}_default"}


def history_database(secret_store, agentsview=False):
    """Give Ergo its own role and database in the API's PostgreSQL."""
    password = secret_store.password("ergo-history")
    require(re.fullmatch(r"[0-9a-f]{48}", password), "Unexpected IRC history password format.")
    sql = "\n".join([
        "DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'ergo') THEN CREATE ROLE ergo LOGIN; END IF; END $$;",
        f"ALTER ROLE ergo WITH LOGIN PASSWORD '{password}';",
        "SELECT 'CREATE DATABASE ergo_history OWNER ergo' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'ergo_history')\\gexec",
        "",
    ])
    compose("exec", "-T", "postgres", "psql", "-q", "-v", "ON_ERROR_STOP=1", "-U", "subspace", "-d", "subspace",
            input_text=sql)
    if agentsview:
        view_password = secret_store.password("agentsview-postgres")
        reader_password = secret_store.password("agentsview-reader")
        for value in (view_password, reader_password):
            require(re.fullmatch(r"[0-9a-f]{48}", value), "Unexpected AgentsView password format.")
        sql = "\n".join([
            "SELECT 'CREATE ROLE agentsview LOGIN' WHERE NOT EXISTS "
            "(SELECT FROM pg_roles WHERE rolname = 'agentsview')\\gexec",
            "SELECT 'CREATE ROLE agentsview_reader LOGIN' WHERE NOT EXISTS "
            "(SELECT FROM pg_roles WHERE rolname = 'agentsview_reader')\\gexec",
            f"ALTER ROLE agentsview WITH LOGIN PASSWORD '{view_password}';",
            f"ALTER ROLE agentsview_reader WITH LOGIN PASSWORD '{reader_password}' "
            "NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;",
            "SELECT 'CREATE DATABASE agentsview OWNER agentsview' WHERE NOT EXISTS "
            "(SELECT FROM pg_database WHERE datname = 'agentsview')\\gexec",
            "REVOKE CONNECT, TEMPORARY ON DATABASE agentsview FROM PUBLIC;",
            "GRANT CONNECT ON DATABASE agentsview TO agentsview_reader;",
            "\\connect agentsview",
            "REVOKE CREATE ON SCHEMA public FROM PUBLIC;",
            "REVOKE EXECUTE ON FUNCTION pg_catalog.lo_creat(integer), pg_catalog.lo_create(oid), "
            "pg_catalog.lo_from_bytea(oid, bytea) FROM PUBLIC;",
            "GRANT EXECUTE ON FUNCTION pg_catalog.lo_creat(integer), pg_catalog.lo_create(oid), "
            "pg_catalog.lo_from_bytea(oid, bytea) TO agentsview;",
            "ALTER ROLE agentsview_reader IN DATABASE agentsview SET default_transaction_read_only = on;",
            "CREATE SCHEMA IF NOT EXISTS agentsview AUTHORIZATION agentsview;",
            "GRANT USAGE ON SCHEMA agentsview TO agentsview_reader;",
            "GRANT SELECT ON ALL TABLES IN SCHEMA agentsview TO agentsview_reader;",
            "ALTER DEFAULT PRIVILEGES FOR ROLE agentsview IN SCHEMA agentsview "
            "GRANT SELECT ON TABLES TO agentsview_reader;",
            "",
        ])
        compose("exec", "-T", "postgres", "psql", "-q", "-v", "ON_ERROR_STOP=1",
                "-U", "subspace", "-d", "subspace", input_text=sql)
        say("AgentsView uses its own database (agentsview) in the same PostgreSQL")
    say("PostgreSQL holds the API's database and Ergo's history database (ergo_history)")


def api_token(answers, email=None, existing_only=False):
    # In a database setup did not create, sign in only as someone already there (subspace-api's auth:dev), so a
    # mistyped --organisation or --admin-email never adds an organisation or a person. An empty one is exempt.
    existing = ["-e", "DEV_TOKEN_EXISTING_ONLY=true"] if external_database(answers) or existing_only else []
    try:
        token = compose("exec", "-T", *existing, "api", "bun", "run", "--silent", "auth:dev",
                        email or answers["adminEmail"], answers["organisation"], capture=True).splitlines()[-1].strip()
    except SetupError:
        if not existing:
            raise
        raise SetupError(f"Could not sign {email or answers['adminEmail']} in to the development organisation "
                         f"{answers['organisation']} in the existing PostgreSQL (see above). Setup adds no organisation "
                         "or person to a database it did not create: pass the --organisation and --admin-email of an "
                         "administrator who is already there.") from None
    require(JWT.fullmatch(token), "The API did not return a development token.")
    return token


def existing_administrator(answers, token):
    """Stop unless the admin's token is an administrator's: in an existing database an ordinary member could
    create the fleet's initiative before registration refused them, so this comes before any write."""
    require(api_call(token, "GET", "/me").get("isAdmin"),
            f"{answers['adminEmail']} is not an administrator of the development organisation "
            f"{answers['organisation']} in the existing PostgreSQL, and only one may register fleets. "
            "Pass an administrator's email with --admin-email.")


def api_call(token, method, path, body=None):
    data = None if body is None else json.dumps(body).encode()
    request = Request(f"http://{LOOPBACK}:{API_PORT}/api/v1{path}", data=data, method=method, headers={
        "Authorization": f"Bearer {token}", "Accept": "application/json", "Content-Type": "application/json"})
    try:
        with urlopen(request, timeout=30) as response:
            text = response.read().decode()
    except HTTPError as error:
        detail = problem_detail(error)
        error.close()
        raise ApiError(f"The Subspace API returned HTTP {error.code} for {method} {path}.", error.code, detail) \
            from None
    except (URLError, OSError):
        raise SetupError(f"Could not reach the Subspace API for {method} {path}.") from None
    return json.loads(text) if text else {}


def fleet_records_for(config, private):
    """The fleet's validated config and its API records, as the installer will validate them.

    Agent dispatch is left out: its token is minted for the rear admiral's agent record, made from these records.
    So is incident monitoring, which the records do not use and whose dispatch watches need agent dispatch.
    """
    config = {key: value for key, value in config.items() if key not in ("agentDispatch", "incidentMonitoring")}
    private = {key: value for key, value in private.items()
               if key not in ("rearAdmiralApiToken", "incidentMonitoringEnv")}
    try:
        cfg = runtime.validate(config, private, check_files=False)
        return cfg, fleet_records.check(cfg["slug"], fleet_records.roster(cfg))
    except (runtime.Invalid, fleet_records.Refused) as error:
        raise SetupError(str(error)) from None


def register_own(token, config, private):
    """Register this fleet, its standard channels, ships and officers with the API on this VM; return the records.

    The fleet installer's 'fleetctl register' sends the same records again afterwards and finds nothing to change.
    """
    cfg, records = fleet_records_for(config, private)
    try:
        fleet_records.register(lambda method, path, body: api_call(token, method, path, body),
                               fleet_records.fleet_fields(cfg), records, say=say)
    except fleet_records.Refused as error:
        raise SetupError(str(error)) from None
    return records


def provision_paired(answers, saved, checked, api_block, adopt):
    """Provision a paired fleet (ApiMode.registration "root") as root with the API's auth:provision-fleet
    (pairing_setup): its organisation and owner, the fleet, standard channels, ships and officers, its initiative and
    an enrolment grant. Returns the api block and the grant, which, like the command's whole output, is never printed
    or put in a message. Refused, the recorded initiative stays; provisioned, the answers record what was
    (pairing_setup.record), before its output is read, and the organisation and owner are fixed."""
    cfg, records = fleet_records_for(*registration_inputs(checked, late_values(api_block, checked.private, "")))
    spec = pairing_setup.specification(answers, fleet_records.fleet_fields(cfg), records, adopt)
    previous = answers.get("provisioned")
    if gone := pairing_setup.removed(previous, spec):
        say(f"WARNING: {', '.join(gone)} left the roster, but their agent records in the Subspace API stay active "
            "until an administrator deactivates them.")
    say("provisioning the fleet, its ships and officers, its initiative and the officers' enrolment as root")
    try:
        output = compose(*api_script_as_root("auth:provision-fleet"), input_text=json.dumps(spec), capture=True)
    except SetupError:
        if answers.get("initiativeId") != saved.get("initiativeId"):
            restore_initiative(answers, saved)
        raise SetupError(pairing_setup.REFUSED) from None
    answers["provisioned"] = pairing_setup.record(spec, previous)
    save_answers(answers)
    try:
        grant, initiative = pairing_setup.provisioned(output, runtime.ENROLMENT_TOKEN_TEXT)
    except pairing_setup.Refused as error:
        raise SetupError(str(error)) from None
    answers.update(initiativeId=initiative)
    save_answers(answers)
    store_enrolment_token(grant)
    return {**api_block, "initiatives": [initiative]}, grant


def first_owner_invite(answers, args):
    """A paired fleet's owner's first invite (auth:owner's, only its code), made on its first successful run and only
    for an interactive one, as gather has it, with a terminal for the code too: never an unattended run
    (--non-interactive, which ./install.sh --yes passes even with a terminal), a coding agent's transcript or a log.
    Otherwise, None and the closing line saying how to get one."""
    command = owner_invite_command(answers)
    if answers["provisioned"]["inviteSettled"]:
        return None, pairing_setup.no_invite("settled", command)
    if args.non_interactive or not (sys.stdin.isatty() and sys.stdout.isatty()):
        return None, pairing_setup.no_invite("unattended", command)
    try:
        return pairing_setup.invite(compose(*api_script_as_root("auth:owner", answers["organisation"]),
                                            capture=True)), None
    except (SetupError, pairing_setup.Refused) as error:
        say(f"WARNING: {error}")
        return None, pairing_setup.no_invite("failed", command)


def rear_admiral_token(answers, records):
    """A development token for the rear admiral's own agent identity, which agent dispatch acts as."""
    # A development token expires after eight hours, so dispatch stops until setup runs again or the API moves
    # to WorkOS or Entra with a long-lived token (installer README, 'Agent dispatch'). Keep the current one
    # while it has more than half its life left, so a rerun does not restart the gateway for a new token.
    current = read_json(INPUTS / "fleet.secrets.json", {}).get("rearAdmiralApiToken", "")
    if token_seconds_left(current) > 4 * 3600:
        return current
    return api_token(answers, records["rearAdmiral"]["serviceTokenClientId"])


def token_seconds_left(token, now=None):
    """Seconds until a bearer JWT's exp claim, read without verifying it; 0 when unknown or expired."""
    try:
        payload = token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        return max(0, int(claims["exp"]) - int(time.time() if now is None else now))
    except (AttributeError, IndexError, KeyError, TypeError, ValueError):
        return 0


def seed_demo(answers):
    say("seeding fictional demo data")
    compose("exec", "-T", "-e", f"SEED_EMAIL={answers['adminEmail']}", "-e", f"SEED_ORGANISATION={answers['organisation']}",
            "-e", f"SEED_IRC_HOST={irc_endpoint(answers)[0]}", "-e", f"SEED_IRC_PLAIN_PORT={IRC_PLAIN}",
            "-e", f"SEED_IRC_TLS_PORT={IRC_TLS if answers['irc'] == 'local' else answers['ircPort']}",
            "api", "bun", "run", "--silent", "seed:demo")


def fleet_initiative(token, name, slug, known=None, exclude=(), adopt=False, hint=""):
    """Find the recorded initiative or a matching one, or create it if neither is available.

    An explicitly adopted initiative can already have an assigned fleet. A recorded or name-matched
    initiative stays eligible if it is unassigned or the fleet is already assigned.
    """
    mine = {row["id"]: row for row in api_call(token, "GET", "/me/initiatives").get("items", [])}

    fleet_id = None

    def available(row):
        nonlocal fleet_id
        assigned = initiative_fleet_ids(row, effective=True)
        if not assigned or (row.get("fleet") or {}).get("slug") == slug:
            return True
        if not isinstance(row.get("fleetIds"), list):
            return False
        if fleet_id is None:
            try:
                fleet_id = api_call(token, "GET", f"/fleets/{slug}")["id"]
            except ApiError as error:
                if error.status != 404:
                    raise
                fleet_id = ""
        return fleet_id in assigned

    row = initiative_row(token, known) if known else None
    require(row or not adopt, f"There is no initiative {known} to adopt.")
    if row and not adopt and not available(row):
        if isinstance(row.get("fleetIds"), list):
            say(f"WARNING: initiative {row.get('name')} ({known}) is no longer assigned to fleet {slug}. "
                f"Run setup with --initiative {known} to add the fleet again{hint}.")
        else:
            say(f"WARNING: initiative {row.get('name')} ({known}), recorded as fleet {slug}'s, now belongs to "
                f"{fleet_label(row)}. Setup leaves it there and registers no initiative for {slug} on this run: only an "
                f"explicit adoption moves one. To move it back, run 'sudo subspace-fleetctl assign {known} {slug}'"
                f"{hint}.")
        return None
    found = known if row else None
    cursor = ""
    while not found:
        page = api_call(token, "GET", "/initiatives?limit=100" + (f"&cursor={quote(cursor)}" if cursor else ""))
        found = next((row["id"] for row in page.get("items", []) if row.get("name") == name
                      and row["id"] not in exclude and available(row)), None)
        cursor = page.get("nextCursor") or ""
        if not cursor:
            break
    if found:
        if found not in mine:
            say(f"the fleet's initiative {found} does not list you as a member; add yourself in the desktop"
                if found == known else
                f"found an initiative named {name} that you are not a member of; add yourself in the desktop")
        return found
    me = api_call(token, "GET", "/me")
    return api_call(token, "POST", "/initiatives", {
        "name": name, "ownerId": me["userId"], "status": "active",
        "description": f"Work for the {name} fleet. Talk to the rear admiral in {standard_channels.starbase(slug)}.",
        "channelConfiguration": {"memberUserIds": [me["userId"]]},
    })["id"]


def initiative_row(token, initiative):
    """The initiative as the API on this VM has it, or None when there is none with that ID."""
    try:
        return api_call(token, "GET", f"/initiatives/{initiative}")
    except ApiError as error:
        if error.status == 404:
            return None
        raise


def fleet_label(row):
    """The fleet an initiative row belongs to, for a message."""
    other = row.get("fleet") or {}
    return f"fleet {other.get('name') or other['slug']} ({other['slug']})" if other.get("slug") else f"fleet {row['fleetId']}"


def restore_initiative(answers, saved):
    """Put back the initiative the saved answers had, or none, and save the answers: a later run neither takes a
    refused ID for a recorded one nor finds or creates another in its place."""
    answers.pop("initiativeId", None)
    if saved.get("initiativeId"):
        answers["initiativeId"] = saved["initiativeId"]
    save_answers(answers)


def unknown_initiative(answers, saved):
    """Stop because the initiative --initiative names does not exist, after putting back the one the answers had
    (restore_initiative)."""
    initiative = answers["initiativeId"]
    restore_initiative(answers, saved)
    raise SetupError(f"There is no initiative {initiative} in the development organisation {answers['organisation']}, "
                     "so setup stopped before changing any tracker record. Check the ID given with --initiative (the "
                     "desktop shows it, as does GET /api/v1/initiatives), or leave --initiative out to keep the "
                     "fleet's current one.")


def initiative_fleet_ids(row, *, effective=False):
    """Read direct or inherited assignments, with a fallback for older APIs."""
    if effective and isinstance(row.get("effectiveFleetIds"), list):
        return row["effectiveFleetIds"]
    fleet_ids = row.get("fleetIds")
    if isinstance(fleet_ids, list):
        return fleet_ids
    return [row["fleetId"]] if row.get("fleetId") else []


def adopt_initiative(token, slug, initiative, *, adopt=True):
    """Add the fleet while keeping current assignments on APIs that support sharing."""
    fleet = api_call(token, "GET", f"/fleets/{slug}")["id"]
    row = api_call(token, "GET", f"/initiatives/{initiative}")
    assigned = initiative_fleet_ids(row, effective=True)
    if fleet in assigned or (assigned and not adopt):
        return
    if isinstance(row.get("fleetIds"), list):
        api_call(token, "PUT", f"/initiatives/{initiative}/fleets",
                 {"fleetIds": [*assigned, fleet], "version": row["version"]})
        say(f"added this fleet to initiative {row.get('name')} ({initiative})")
    else:
        api_call(token, "PUT", f"/initiatives/{initiative}/fleet", {"fleetId": fleet})
        say(f"assigned initiative {row.get('name')} ({initiative}) to this fleet"
            + (f", moving it from {fleet_label(row)}" if assigned else ""))


def agent_reader(answers, members, config):
    """A read-only GET of the fleet's Subspace API as its rear admiral's own agent record, with a hosted API
    through its signing-proxy socket and with an API on this VM through the agent listener, so it sees what the
    fleet's officers see; or None and the reason there is none yet."""
    rear = members[0]
    if answers.get("apiUrl") or (answers.get("api") and local_signed_api(config)):
        socket = runtime.agent_socket(rear["id"])
        if not socket.is_socket():
            return None, "the officers have not enrolled with the Subspace API yet"
        source = installed_features()

        def get(path):
            try:
                # Bun keeps no transpiler cache for this read, so a dry run writes nothing.
                result = subprocess.run([source.bun, source.entry, "subspace", "request", "--socket",
                                         socket, f"/api/v1{path}"], capture_output=True, text=True, timeout=30,
                                        check=False, stdin=subprocess.DEVNULL,
                                        env={**os.environ, "BUN_RUNTIME_TRANSPILER_CACHE_PATH": "0"})
            except (OSError, subprocess.TimeoutExpired):
                raise ApiError(f"Could not ask the hosted Subspace API for GET {path}.", None) from None
            if result.returncode:
                raise ApiError(f"The hosted Subspace API refused GET {path}: {result.stderr.strip()[:200]}", None)
            return json.loads(result.stdout or "{}")
        return get, None
    if not answers.get("api") or not (INPUTS / "api.env").is_file() or not agent_listener_enabled():
        return None, "this VM's API has no agent listener"

    def get(path):
        request = Request(f"http://{LOOPBACK}:{AGENT_API_PORT}/api/v1{path}",
                          headers={"X-Subspace-Agent": rear["account"], "Accept": "application/json"})
        try:
            with urlopen(request, timeout=15) as response:
                return json.loads(response.read().decode() or "{}")
        except HTTPError as error:
            error.close()
            raise ApiError(f"The Subspace API returned HTTP {error.code} for GET {path}.", error.code) from None
        except (URLError, OSError, ValueError):
            raise ApiError(f"Could not reach the Subspace API's agent listener for GET {path}.", None) from None
    return get, None


def ownership_lines(get, repositories, initiative=None, *, registration, adopt=False):
    """What the tracker says about this fleet's work, as its rear admiral reads it (get).

    A project belongs to its initiative's fleet, or else to the fleet of the initiative's nearest ancestor with one,
    and the API refuses a fleet agent's assignment, or Ready for agents flag, in another fleet's project
    (subspace-api src/fleet-ownership.ts). So this names each tracker project linked to one of the fleet's GitHub
    repositories that belongs to another fleet, with the initiative that makes it so, and the fleet's own
    initiative (setup's answer, which --initiative sets) when it is not the fleet's yet. registration is the run's
    ApiMode.registration: setup assigns that initiative to the fleet itself only for "development" or "root" (an
    API on this VM it registers the fleet with); otherwise only an administrator of the API can. Setup assigns one
    that belongs to no fleet, and moves one from another fleet only when --initiative names it on this run
    (adopt). For a paired fleet ("root"), the API's provisioning adds this fleet to it instead, and stops the run
    when the recorded one is another fleet's.
    """
    assigns, root = registration in ("development", "root"), registration == "root"
    me = get("/me")
    fleet = me.get("fleetId")
    if me.get("kind") != "agent" or not fleet:
        return ["could not check which fleet owns this fleet's tracker projects: its rear admiral is not yet a "
                "registered agent of a fleet"]
    rows = {}

    def initiative_row(initiative_id):
        if initiative_id not in rows:
            rows[initiative_id] = get(f"/initiatives/{quote(initiative_id, safe='')}")
        return rows[initiative_id]

    def owner(initiative_id):
        """The initiative that gives a project its fleet, and the initiatives on the way to it."""
        path = []
        while initiative_id and initiative_id not in path:
            path.append(initiative_id)
            row = initiative_row(initiative_id)
            if initiative_fleet_ids(row):
                return row, path
            initiative_id = row.get("parentId")
        return None, path

    def remedy(initiative_id, record=True):
        if isinstance(rows[initiative_id].get("fleetIds"), list):
            return (f"run setup again with --initiative {initiative_id}" if assigns else
                    f"ask an administrator to add this fleet to initiative {initiative_id} in Subspace"
                    + (f", and pass --initiative {initiative_id} to record it as the fleet's" if record else ""))
        if assigns:
            return f"run setup again with --initiative {initiative_id}, which assigns it, and all below it, to this fleet"
        return (f"ask an administrator of the Subspace API to assign it to this fleet (PUT /api/v1/initiatives/"
                f'{initiative_id}/fleet with {{"fleetId": "{fleet}"}})'
                + (f", and pass --initiative {initiative_id} to record it as the fleet's" if record else ""))

    lines, ours, seen = [], [], set()
    own, takes = None, False
    if initiative:
        try:
            own = initiative_row(initiative)
        except ApiError as error:
            if error.status != 404:
                raise
            return [f"WARNING: the tracker has no initiative {initiative}: check the ID given with --initiative"
                    + ("; a real run stops before changing any tracker record." if assigns else ".")
                    if adopt else
                    f"WARNING: the tracker has no initiative {initiative}, which setup recorded as the fleet's"
                    + ("; a real run finds or creates one by the fleet's name." if assigns else ".")]
        # The run gives it to this fleet: one of no fleet as the installer registers it, one of another fleet only
        # when --initiative names it.
        takes = assigns and (adopt or not initiative_fleet_ids(own, effective=True))
    for repository in repositories:
        page = get(f"/repositories/projects?repository={quote(repository, safe='')}&limit=100")
        for project in page.get("items", []):
            if project["id"] in seen:
                continue
            seen.add(project["id"])
            row, path = owner(project.get("initiativeId"))
            if not row or fleet in initiative_fleet_ids(row):
                ours.append(project["key"])
                continue
            where = (f"tracker project {project['key']} ({repository}) belongs to {fleet_label(row)} through "
                     f"initiative {row.get('name')} ({row['id']})")
            if initiative in path and takes:
                lines.append(f"{where}; setup assigns the fleet's initiative {initiative}, on that path, to this "
                             "fleet, which makes it this fleet's.")
            else:
                lines.append(f"WARNING: {where}, so this fleet's officers are refused when they assign its issues or "
                             f"mark them Ready for agents. To make it this fleet's, {remedy(row['id'])}.")
    if own and fleet not in initiative_fleet_ids(own, effective=True):
        name = f"the fleet's initiative {own.get('name')} ({initiative})"
        if takes:
            moved = (f", moving it from {fleet_label(own)}"
                     if own.get("fleetId") and not isinstance(own.get("fleetIds"), list) and not root else "")
            lines.append(f"setup assigns {name} to this fleet{moved}.")
        elif root:
            # The fleet it belongs to may be an ancestor's, as for a project.
            lines.append(f"WARNING: {name} belongs to {fleet_label(owner(initiative)[0] or own)}, so {PAIRED_STOP} To "
                         f"add this fleet to it, pass --initiative {initiative}.")
        elif assigns:
            if isinstance(own.get("fleetIds"), list):
                lines.append(f"WARNING: {name} is assigned to other fleets. To add this fleet, {remedy(initiative)}.")
            else:
                lines.append(f"WARNING: {name} belongs to {fleet_label(own)}, and setup leaves it there. To make it this "
                             f"fleet's, {remedy(initiative)}.")
        else:
            other = f" but to {fleet_label(own)}" if own.get("fleetId") else ""
            lines.append(f"WARNING: {name} is not assigned to it{other}: {remedy(initiative, record=False)}.")
    if ours:
        lines.append(f"tracker projects {', '.join(sorted(set(ours)))} belong to this fleet or to none, so its "
                     "officers may assign their issues")
    elif not lines:
        lines.append("no tracker project lists this fleet's GitHub repositories, so setup cannot tell which fleet "
                     "owns its work")
    return lines


# What a paired fleet's real run does with a recorded initiative the API cannot give it.
PAIRED_STOP = ("a real run stops before changing any tracker record, with private access off; pass --initiative '' to "
               "have setup find or create one.")


def manual_adoption(answers, initiative):
    """The request for an administrator of the Subspace API that adopts the initiative --initiative names, for a
    fleet whose setup cannot assign it: with a hosted API, or one on this VM without development sign-in."""
    why = ("a hosted API's administrators keep its records" if answers.get("apiUrl") else
           "this VM's API no longer offers development sign-in, through which setup acts as its administrator")
    return (f"WARNING: setup cannot assign the initiative given with --initiative ({initiative}) to this fleet, as "
            f"{why}. Ask an administrator to add fleet {answers['slug']} in Subspace under Admin > Initiatives.")



def ownership_check(answers, members, config, registration, adopt=False):
    """Say what ownership_lines finds; a check that cannot run says why, and never stops setup.

    registration is the run's ApiMode.registration, None without an API on this VM. adopt says --initiative named
    the fleet's initiative on this run. When setup cannot assign it, the request for an administrator follows a
    check that cannot run; one that runs names the fleet's own ID in it.
    """
    initiative = answers.get("initiativeId")
    local = bool(answers.get("api")) and not answers.get("apiUrl")
    # Setup acts as the admin through development sign-in, which a new fleet's API offers, or as root for a paired
    # fleet.
    assigns = registration in ("development", "root")
    manual = adopt and initiative and (local or answers.get("apiUrl")) and not assigns
    get, reason = agent_reader(answers, members, config)
    repositories = [name for row in config.get("repositories", []) if isinstance(row, dict)
                    if (name := runtime.github_repository(str(row.get("url", ""))))]
    if not get:
        say(f"not checking which fleet owns this fleet's tracker projects: {reason}")
        if manual:
            say(manual_adoption(answers, initiative))
        return
    try:
        lines = ownership_lines(get, repositories, initiative, registration=registration, adopt=adopt)
    except (ApiError, ValueError, KeyError, TypeError, AttributeError) as error:
        say(f"could not check which fleet owns this fleet's tracker projects: {error}")
        if manual:
            say(manual_adoption(answers, initiative))
        return
    for line in lines:
        say(line)


def installed_records():
    """This fleet's validated config and API records, from the inputs setup last wrote."""
    config, private = read_json(INPUTS / "fleet.json"), read_json(INPUTS / "fleet.secrets.json")
    require(config and private, "Set the fleet up first.")
    return fleet_records_for(config, private)


def fleet_registration(answers):
    """The non-secret description of this fleet that another fleet's API needs: the fleet, its standard
    channels, a ship per captain and the officers' agent records (fleet_records).

    fleetApiUrl is the address --fleet-api-url gave, or null while the Fleet API is off. Otherwise it is left
    out, so the API keeps what it has: the SSH tunnel's loopback end on the desktop is the first fleet's, since
    every fleet's tunnel uses the same local ports.
    """
    cfg, records = installed_records()
    host, port = irc_endpoint(answers)
    registration = {"slug": answers["slug"], "name": answers["name"], "ircHost": host, "ircPort": port,
                    "ircTls": answers["irc"] != "local", **records}
    if not cfg["stargate"].get("api"):
        registration["fleetApiUrl"] = None
    elif answers.get("fleetApiUrl"):
        registration["fleetApiUrl"] = answers["fleetApiUrl"]
    return registration


def registration_ready():
    """Fail unless this VM's API can register further fleets."""
    answers = read_json(INPUTS / "answers.json", {})
    require(answers.get("api"), "The Subspace API is not set up on this VM.")
    require(dev_auth_enabled(), "This API no longer offers development sign-in, so the installer cannot register "
            "further fleets with it. Register them as an administrator instead (INSTALL.md, 'One fleet or several').")
    return answers


def register_fleet(registration):
    """Register another fleet, its standard channels, ships and officers, and an initiative for it, with the
    API on this VM."""
    answers = registration_ready()
    require(isinstance(registration, dict), "The fleet registration must be a JSON object.")
    slug, name = registration.get("slug"), registration.get("name")
    require(isinstance(slug, str) and SLUG.fullmatch(slug), "The registration has an invalid fleet ID.")
    require(slug != answers["slug"], "That is this VM's own fleet.")
    require(isinstance(name, str) and 1 <= len(name) <= 100 and "\n" not in name, "The registration has an invalid name.")
    known = {"slug", "name", "ircHost", "ircPort", "ircTls", "starbaseChannel", "commandChannel", "rearAdmiral", "captains",
             "fleetApiUrl"}
    require(registration.keys() <= known, "The registration has fields this installer does not know. Set the fleet "
            "up again with the same version of the installer as this VM.")
    records = {key: registration.get(key) for key in ("starbaseChannel", "commandChannel", "rearAdmiral", "captains")}
    try:
        fleet_records.check(slug, records)
    except fleet_records.Refused as error:
        raise SetupError(f"{error} Set the fleet up again with this version of the installer.") from None
    hostname = registration.get("ircHost")
    require(isinstance(hostname, str) and not loopback_irc_host(hostname),
            "A further fleet needs a remote IRC server (--irc-server or --irc remote --irc-host).")
    port = registration.get("ircPort")
    require(isinstance(registration.get("ircHost"), str) and isinstance(port, int) and 1 <= port <= 65535,
            "The registration has an invalid IRC server.")
    fields = {key: registration[key] for key in ("slug", "name", "ircHost", "ircPort")}
    fields["ircTls"] = bool(registration.get("ircTls"))
    if registration.get("fleetApiUrl") is not None:
        try:
            fields["fleetApiUrl"] = fleet_records.fleet_api_url(registration["fleetApiUrl"])
        except fleet_records.Refused as error:
            raise SetupError(f"The registration has an invalid fleetApiUrl. {error}") from None
        require(urlsplit(fields["fleetApiUrl"]).hostname not in fleet_validate.LOOPBACK_HOSTS,
                "A further fleet's Fleet API address cannot be on the desktop's loopback, which the first fleet's "
                "SSH tunnel uses. Give that fleet an HTTPS address with --fleet-api-url, or 'tunnel' to leave it out.")
    elif "fleetApiUrl" in registration:
        fields["fleetApiUrl"] = None
    token = api_token(answers)
    try:
        fleet_records.register(lambda method, path, body: api_call(token, method, path, body), fields, records, say=say)
    except fleet_records.Refused as error:
        raise SetupError(str(error)) from None
    registered = answers.setdefault("registeredFleets", {}).setdefault(slug, {})
    initiative = fleet_initiative(token, name, slug, registered.get("initiativeId"), exclude=[answers.get("initiativeId")])
    if initiative:
        adopt_initiative(token, slug, initiative, adopt=False)
        registered.update(initiativeId=initiative)
    registered.pop("channels", None)
    write_json(INPUTS / "answers.json", answers)
    say(f"registered fleet {name} ({slug}), its ships and officers" + (f", with initiative {initiative}" if initiative else ""))


def register_fleet_services(argv, source):
    """Apply a fleet VM's service snapshot through the API on this host."""
    require(len(argv) == 2 and UUID.fullmatch(argv[0]) and argv[1] == "-",
            "Usage: subspace-setup register-fleet-services FLEET_UUID - < services.json")
    require((INPUTS / "api.env").is_file(), "The Subspace API is not set up on this VM.")
    limit = 64 * 1024
    contents = source.read(limit + 1)
    require(len(contents) <= limit, "The fleet service snapshot exceeds 64 KiB.")
    try:
        request = contents.decode("utf-8")
    except UnicodeDecodeError:
        raise SetupError("The fleet service snapshot must be UTF-8 JSON.") from None
    compose(*api_script_as_root("auth:provision-fleet", "--services-for", argv[0].lower()), input_text=request)


# Summary ---------------------------------------------------------------------

def fleet_channels(answers, members):
    """The fleet's standard channels: Starbase, the command channel, then one ship channel per captain."""
    return standard_channels.standard(answers["slug"], [person["id"] for person in members[1:]],
                                      answers.get("officerNames") == "plain")


def installed_irc_auth():
    """How the installed fleet's officers sign in to a remote IRC server, from its own fleet.json, or None."""
    try:
        irc = read_json(FLEET_ETC / "fleet.json", {}).get("irc") or {}
    except (OSError, ValueError, AttributeError):
        return None
    auth = irc.get("auth") if irc.get("mode") == "remote" else None
    return auth if auth in ("certificate", "password") else None


def installed_bundle(agent_id):
    """The certificate bundle the installed fleet signs an officer in with, or None."""
    try:
        text = (FLEET_ETC / "irc-certs" / f"{agent_id}.pem").read_text()
    except (OSError, UnicodeDecodeError):
        return None
    return text


def officer_certificates(members, generate):
    """Each officer's IRC certificate bundle in the fleet's secrets directory, where the fleet installer takes it
    from, as {account: (path, SHA-256 fingerprint)}. A missing one is the installed fleet's, so a fingerprint
    already bound stays valid, else a new one, made once. A dry run writes nothing: it reads the installed
    bundle, or reports None for one the real run will make."""
    result = {}
    for person in members:
        path = INPUTS / "fleet.secrets" / person["id"] / runtime.IRC_CLIENT_PEM
        installed = None if path.exists() else installed_bundle(person["id"])
        if not path.exists() and generate:
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            os.chmod(path.parent.parent, 0o700)
            write_private(path, installed or runtime.new_irc_bundle(person["account"]))
        guarded(path)
        text = path.read_text() if path.exists() else installed
        fingerprint = runtime.irc_fingerprint(text, str(path)) if text else None
        result[person["account"]] = (path, fingerprint)
    return result


def certificate_lines(answers, certificates):
    """What the IRC server's operator runs for each officer: register its account with no password, then bind its
    certificate. Fingerprints only, never key material."""
    lines = [f"officers sign in to {answers['ircHost']} with certificates (SASL EXTERNAL); an IRC operator with "
             "NickServ's accreg capability registers each account and binds its certificate (or pass "
             "--irc-operator and --irc-operator-password-file and setup does it):"]
    for account, (_, fingerprint) in certificates.items():
        if fingerprint:
            lines += [f"  {account}: SHA-256 {fingerprint}", f"    /NS SAREGISTER {account}",
                      f"    /NS CERT ADD {account} {fingerprint}"]
        else:
            lines.append(f"  {account}: the real run generates its certificate and prints these lines for it")
    return lines


def secret_file(path, option, label):
    """What a root-only file holds, stripped, for this run only. Messages name the file, never what it holds."""
    require(Path(path).is_absolute(), f"{option} needs an absolute path to a file on this VM.")
    try:
        info = os.lstat(path)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == SECRET_OWNER and not info.st_mode & 0o077,
                f"The {label} file {path} must be a regular file owned by root with mode 0600: chmod 600 {path}.")
        return Path(path).read_text().strip()
    except (OSError, UnicodeDecodeError):
        raise SetupError(f"Cannot read the {label} file {path}.") from None


def password_file(path, option, label):
    """A password from a root-only file, for this run only. Messages name the file, never what it holds."""
    password = secret_file(path, option, label)
    require(password and len(password) <= 512 and not re.search(r"[\s\x00]", password),
            f"The {label} file {path} must hold one password on one line.")
    return password


# The longest bearer token the Subspace API reads (subspace-api src/auth.ts); identity providers' access tokens
# are often 600 to 2,000 characters.
API_TOKEN_LIMIT = 16_384


def bearer_token_file(path, option, label):
    """A bearer token from a root-only file, for this run only: one line of printable ASCII, at most the API's own
    limit. Messages name the file, never what it holds."""
    token = secret_file(path, option, label)
    require(re.fullmatch(rf"[\x21-\x7e]{{1,{API_TOKEN_LIMIT}}}", token),
            f"The {label} file {path} must hold one bearer token on one line, at most {API_TOKEN_LIMIT:,} characters.")
    return token


def irc_operator(args):
    """The IRC operator's name and password for this run, and the account its connection signs in to first, or
    None. Passwords are read from root-only files and are never printed or saved."""
    if not args.irc_operator:
        return None
    require(re.fullmatch(r"[A-Za-z0-9_.\[\]{}|^`-]{1,64}", args.irc_operator), "Invalid --irc-operator name.")
    password = password_file(args.irc_operator_password_file, "--irc-operator-password-file", "IRC operator password")
    account = None
    if args.irc_operator_account:
        require(re.fullmatch(r"[A-Za-z0-9_.\[\]{}|^`-]{1,64}", args.irc_operator_account),
                "Invalid --irc-operator-account name.")
        account = (args.irc_operator_account, password_file(
            args.irc_operator_account_password_file, "--irc-operator-account-password-file", "IRC account password"))
    return args.irc_operator, password, account


# IRC accounts setup registered (SAREGISTER) for a certificate whose binding (CERT ADD) it has not seen succeed.
IRC_REGISTERED = "irc-registered.json"


def registered_accounts():
    """{account: certificate fingerprint} for accounts an earlier run registered with NickServ and may have stopped
    before binding: the next run finishes the binding instead of taking the account for someone else's."""
    value = read_json(INPUTS / IRC_REGISTERED, {})
    return value if isinstance(value, dict) else {}


def note_registered(account, fingerprint=None):
    """Record that setup created an account for a certificate (fingerprint), or forget it once it signs in."""
    registered = registered_accounts()
    if fingerprint:
        registered[account] = fingerprint
    elif registered.pop(account, None) is None:
        return
    write_json(INPUTS / IRC_REGISTERED, registered)


def check_certificates(answers, members, certificates, operator, register):
    """With the operator's credential: check it, register the officers' accounts and bind their certificates
    (register), and check that each certificate signs in as its account. A dry run only checks. An account an
    earlier run registered and stopped before binding (registered_accounts) is only bound."""
    host, port, ca = answers["ircHost"], answers["ircPort"], answers.get("ircCa")
    name, password, signed_in_as = operator

    def unbound():
        """The officers whose certificate does not sign in to their account yet."""
        missing = {}
        for account, (path, fingerprint) in certificates.items():
            if fingerprint:
                signed_in = irc_accounts.check_login(host, port, ca, str(path))
                say(f"{account}: its certificate {'signs in' if signed_in == account else 'does not sign in yet'}")
                if signed_in != account:
                    missing[account] = fingerprint
        return missing
    try:
        missing = unbound()
        # Only accounts whose certificate does not sign in yet are registered; a rerun registers nothing.
        earlier = {account for account, fingerprint in registered_accounts().items() if missing.get(account) == fingerprint}
        replies = irc_accounts.register(host, port, ca, name, password, missing if register else {}, signed_in_as,
                                        registered=earlier, created=note_registered)
        if not register:
            say(f"the IRC operator {name} is accepted on {host}")
        for account, lines in replies.items():
            say(f"NickServ for {account}: " + " / ".join(lines))
        failed = list(unbound()) if register and missing else []
        for account in set(missing) - set(failed) if register else ():
            note_registered(account)
    except irc_accounts.IrcError as error:
        raise SetupError(str(error)) from None
    require(not register or not failed, f"{', '.join(failed)} cannot sign in to {host} with {'its' if len(failed) == 1 else 'their'} "
            "certificate after registration (see NickServ's replies above). Check that the operator's class has "
            "NickServ's accreg capability, or bind the fingerprints by hand, then run setup again.")


def irc_bundle(answers, members, secret_store, certificates=None):
    """What a shared IRC server needs for this fleet: its SASL accounts and channels."""
    channels = fleet_channels(answers, members)
    topics = [f"{answers['name']} Starbase: admirals and the rear admiral",
              f"{answers['name']} fleet command: the rear admiral and the captains, and agent dispatch"] + [
        f"{answers['name']}: {person['name']}'s ship" for person in members[1:]]
    bundle = {
        "fleet": answers["slug"],
        "rearAdmiral": members[0]["account"],
        "accounts": ([{"name": account, "fingerprint": fingerprint} for account, (_, fingerprint) in certificates.items()]
                     if certificates is not None else [
                         {"name": person["account"], "password": secret_store.password(f"irc-{person['account']}")}
                         for person in members]),
        "channels": [{"name": name, "topic": topic} for name, topic in zip(channels, topics, strict=True)],
        "humans": [answers["admin"]],
    }
    write_json(INPUTS / "irc-bundle.json", bundle)
    return bundle


def summary(answers, members, stargate_api, installed, registration):
    """installed: the fleet configuration the run installed; registration the run's ApiMode.registration."""
    local = answers["irc"] == "local"
    view = installed.get("agentsview", {})
    previews = {"port": mockups.PORT, **installed.get("mockupPreviews", answers.get("mockupPreviews", {}))}
    previews_on = len(members) > 1 and previews.get("enabled", True)
    agentsview = view.get("enabled", answers.get("agentsview", True))
    view_port = view.get("port", AGENTSVIEW)
    ports = [DASHBOARD]
    if agentsview:
        ports.append(view_port)
    if local:
        ports = [IRC_PLAIN, IRC_TLS, *ports]
    if answers["api"]:
        ports.insert(0, API_PORT)
    if stargate_api:
        ports.append(STARGATE_API_PORT)
    if previews_on and not mockups.cloudflare(previews):
        ports.append(previews["port"])
    values = {
        "SUBSPACE_FLEET_SLUG": answers["slug"],
        "SUBSPACE_FLEET_NAME": answers["name"],
        "SUBSPACE_FLEET_UNIVERSE": answers.get("universe", "space"),
        "SUBSPACE_ADMIN_ACCOUNT": answers["admin"],
        "SUBSPACE_ADMIN_EMAIL": answers["adminEmail"],
        "SUBSPACE_ORGANISATION": answers["organisation"],
        "SUBSPACE_CHANNELS": " ".join(fleet_channels(answers, members)),
        "SUBSPACE_IRC_MODE": answers["irc"],
        "SUBSPACE_IRC_HOST": LOOPBACK if local else answers["ircHost"],
        "SUBSPACE_IRC_PORT": str(IRC_PLAIN if local else answers["ircPort"]),
        "SUBSPACE_IRC_TLS": "0" if local else "1",
        "SUBSPACE_DEMO": "1" if answers["demo"] else "0",
        "SUBSPACE_API": "1" if answers["api"] else "0",
        "SUBSPACE_STARGATE_API": "1" if stargate_api else "0",
        "SUBSPACE_STARGATE_API_PORT": str(STARGATE_API_PORT),
        "SUBSPACE_AGENTSVIEW": "1" if agentsview else "0",
        "SUBSPACE_AGENTSVIEW_PORT": str(view_port),
        "SUBSPACE_PORTS": " ".join(str(port) for port in ports),
        "SUBSPACE_PREVIEW_URL": mockups.address(previews) if previews_on else "",
        "SUBSPACE_OPERATOR": answers["operator"],
        "SUBSPACE_ACCESS": answers["access"],
        "SUBSPACE_LOCKDOWN": "1" if answers["lockdown"] else "0",
        # A paired fleet pairs its workstations, over the private network, even while that is off, and Desktop's IRC
        # connection must match the address its record advertises there (paired_irc_address), TLS on. Other
        # fleets' summaries are as they were.
        **({"SUBSPACE_SIGN_IN": "pairing"} if registration == "root" else {}),
        **({"SUBSPACE_IRC_ADVERTISE_HOST": advertised["host"], "SUBSPACE_IRC_ADVERTISE_PORT": str(advertised["port"])}
           if registration == "root" and (advertised := paired_irc_address(answers)) else {}),
        **({"SUBSPACE_HOSTED_API": answers["apiUrl"]} if answers.get("apiUrl") else {}),
    }
    return values


# Main ------------------------------------------------------------------------

def edit_inputs(argv):
    """subspace-setup edit [FILE]: open $EDITOR on a file of the fleet's inputs (fleet.json unless named) while
    holding setup's lock, so no run publishes over the edit or installs it unchecked."""
    require(os.geteuid() == 0, "Run subspace-setup as root (sudo).")
    require(len(argv) <= 1, "Use: subspace-setup edit [FILE], a file in the fleet's inputs.")
    path = INPUTS / (argv[0] if argv else FLEET_CONFIG)
    require(path.resolve().parent.is_relative_to(INPUTS.resolve()) and not path.is_symlink(),
            f"subspace-setup edit opens a file in {INPUTS}.")
    with setup_lock():
        run(*shlex.split(os.environ.get("EDITOR") or "vi"), path)


def setup_lock():
    """One guided setup at a time on this VM (setup_inputs.lock, root's), from reading the fleet's inputs to the
    run's end. A dry run as another user changes nothing, so it takes none."""
    if os.geteuid() != 0:
        return contextlib.nullcontext()
    return setup_inputs.lock(SETUP_LOCK, lambda: say("waiting for another subspace-setup run on this VM to finish"))


# How long each local demo network step may take before it is carried as an artifact error, so the lockdown still
# follows: the install downloads Headscale, every other step is local.
DEMO_INSTALL_SECONDS, ARTIFACT_STEP_SECONDS = 600, 60


def inner_deadline(seconds):
    """The limit, just under seconds (the client's own), for a command run inside a container: killing the client
    (docker compose exec, docker exec) cannot stop an exec already running there."""
    return str(max(1, int(seconds) - 3))


def install_demo_network(args, host):
    """Install the demo's Headscale and return the desktop pairing inputs as a best-effort result."""
    host.start_demo_network()
    port = str(args.demo_network_port)
    script = HERE / "local-demo-network.sh"
    run(script, "install", port, inner_deadline(DEMO_INSTALL_SECONDS), timeout=DEMO_INSTALL_SECONDS, keep_stdin=False, host=host)
    step = inner_deadline(ARTIFACT_STEP_SECONDS)
    try:
        result = {"address": run(script, "address", port, step, capture=True, timeout=ARTIFACT_STEP_SECONDS,
                                 keep_stdin=False, host=host),
                  "controlCA": LOCAL_DEMO_CONTROL_CA.read_text(),
                  "fleetCA": (INPUTS / SECRETS_DIR / LOCAL_DEMO_CA[0]).read_text()}
    except (OSError, UnicodeError):
        raise SetupError("Cannot read the local demo's certificates.") from None
    for action, requested in (("desktop-key", args.demo_desktop_key), ("owner-invite", args.demo_owner_invite)):
        if requested:
            result[action] = run(script, action, port, step, capture=True, timeout=ARTIFACT_STEP_SECONDS,
                                 keep_stdin=False, host=host) + "\n"
    return json.dumps(result) + "\n"


def host_artifacts(host, args, answers, stargate_api):
    """The files a host finishes with, gathered after activation and before the lockdown's rollback timer starts,
    each with a time limit; one that cannot be made is carried as an error (HostResults.artifact). The local demo's
    network installs here, so setup can report a failed install without abandoning lockdown."""
    if args.demo_network_port:
        host.artifact("local-demo.json", lambda: install_demo_network(args, host))
        return
    if answers["irc"] == "local":
        host.artifact("irc.password", lambda: irc_secret("irc-admin") + "\n")
    if stargate_api:
        host.artifact("stargate-api.token",
                      lambda: run(FLEET_APP / "lib/fleetctl.py", "api-token", capture=True, timeout=ARTIFACT_STEP_SECONDS,
                                  keep_stdin=False, host=host) + "\n")
    if args.shared_api_target:
        host.artifact("fleet-registration.json", lambda: json.dumps(fleet_registration(answers)) + "\n")


class InstallerCutover:
    """The installer's lock (runtime.install_lock) for one cutover: acquire() takes it with the prepared install's
    freshness checked, and its owner releases it once the apply has finished (release(), which may run again). The
    apply child inherits its open description (fd). The cutover records whether failure cleanup may restore metadata
    before the apply's SIGINT deferral ends."""

    def __init__(self, prepared):
        self.prepared, self.lock, self.held = prepared, None, contextlib.ExitStack()
        self.restore_revocations = True  # No candidate has started yet.

    def acquire(self):
        with contextlib.ExitStack() as stack:
            try:
                lock = stack.enter_context(runtime.install_lock())
                runtime.require(runtime.PreparedInstall.parse(self.prepared.directory) == self.prepared,
                                "The installer handoff changed after prepare. Re-run setup.")
                runtime.check_prepared(self.prepared, verify_source=True)
            except runtime.Invalid as error:
                raise SetupError(str(error)) from None
            self.held = stack.pop_all()
        self.lock = lock  # Only once it is held for the cutover.
        return self

    @property
    def fd(self):
        return self.lock.fileno()

    def release(self):
        self.held.close()
        self.lock = None


def staged_configure(args, *, checked=None, installer=None, baseline=None, post_apply=None):
    """Configure with the fleet's inputs copied: a dry run discards its copy; a real run publishes its own once the
    installer's check has passed (configure), and works on the live inputs from then on. baseline: the inputs as a
    rename read them before its prepare, with its own writes (setup_inputs.tree's form), which they must still be.
    post_apply: the caller's step after a successful apply, inside the same post-activation boundary
    (finish_applied)."""
    global INPUTS, GUARD
    live = INPUTS
    # Enter the watchdog first: it must still cover the scratch directory's potentially slow removal.
    with setup_lock(), contextlib.ExitStack() as stack:
        try:
            upload = host_upload.take_upload()
            host = stack.enter_context(host_upload.setup_results(upload, SECRET_OWNER))
            folder = stack.enter_context(tempfile.TemporaryDirectory(prefix="subspace-setup-"))
            if not args.dry_run and installer is None:
                guard_engineer_grant()
            scratch = Scratch(folder)
            if not args.dry_run and installer is None:  # A rename captured its own before reading anything.
                scratch.capture_installed()
            INPUTS = scratch.inputs
            uploads = host_upload.HostInputs(upload, SECRET_OWNER, live, INPUTS)
            staging = setup_inputs.Staging(live, INPUTS, publishing=not args.dry_run, before=baseline)
            require(not args.demo_network_port or (args.local_demo and not args.dry_run and host.from_host),
                    "--demo-network-port needs --local-demo from a host install, and no --dry-run.")
            uploads.import_(args)
            return prepare_configuration(args, staging, scratch, checked, installer, post_apply, host, uploads)
        finally:
            INPUTS, GUARD = live, None


@contextlib.contextmanager
def gateway_cutover(cutover, revocations):
    """Undo a failed cutover's metadata revocations. setup itself stops no gateway: before the apply starts any
    candidate the live gateways keep running, and once it has, the installer's own cleanup stops every candidate
    and confirms it before exiting (install.sh finish_install). Act on the cutover's recorded permission, not on
    the escaping exception: SIGINT can arrive as the apply's handler is restored or just after it returns."""
    try:
        yield
    except BaseException:
        if cutover.restore_revocations:
            try:
                run(HERE / "lockdown.sh", "restore-metadata", revocations)
            except (OSError, SetupError) as error:
                say(f"could not restore the metadata revocations: {error}")
        raise


def relocated(uploads, answers):
    """answers with each uploaded copy where publication puts it (HostInputs.relocate), keeping the run's own
    StargateRequest, which is no saved answer."""
    serial = uploads.relocate({key: value for key, value in answers.items() if key != "stargateRequest"})
    return {**serial, "stargateRequest": answers["stargateRequest"]} if "stargateRequest" in answers else serial


def save_answers_keeping_ingress(answers, saved):
    """Save this run's answers with the saved private ingress setting, until remove_ingress() has turned ingress
    off: an interrupted run must not record off while ingress may still come back on boot."""
    save_answers({**answers, "privateNetwork": saved["privateNetwork"]} if saved.get("privateNetwork") else answers)


def remove_ingress(answers):
    """Turn private ingress off (if any), then record this run's answers, off included."""
    private_network.remove()
    save_answers(answers)


def planned_private_ingress(network, answers, *, accept_officer_tracker_access_loss=False):
    installed = (" Private ingress is still installed on this VM: pass --private-network off to remove it."
                 if private_network.UNIT.is_file() else "")
    require(answers["api"] and answers["irc"] == "local" and answers["lockdown"],
            "--private-network requires an API and Ergo on this VM and lockdown enabled." + installed)
    # Only a fleet setup paired (registration root), whose dispatch signs as the enrolled rear admiral, keeps
    # dispatch with private ingress. signIn comes first, though paired() requires it too, so that every other fleet
    # gets this refusal before api_mode reads its api.env, as it always has.
    require(not answers["agentDispatch"] or (answers.get("signIn") == "pairing"
                                             and api_mode(answers).registration == "root"),
            "Guided agent dispatch still uses development sign-in; pass --no-agent-dispatch.")
    https, irc_tls = private_network.PORTS
    require(not (set(map(int, answers["allowPorts"])) & {https, irc_tls}),
            f"Private ingress sets its own firewall policy for TCP {https} and {irc_tls}. Remove them from --allow-port.")
    mode = api_mode(answers)
    environment = mode.environment
    require(not (external_database(answers) and dev_sign_in(environment)),
            "Private ingress needs production sign-in. Setup sets up workstation pairing only for a new fleet on its "
            "own PostgreSQL, as it adds no organisation or person to an existing database: configure production "
            "sign-in in api.env first (docs/private-access.md).")
    for path in () if mode.registration == "root" else (FLEET_ETC / "fleet.json", INPUTS / "fleet.json"):
        api = read_json(path, {}).get("api") or {}
        if urlsplit(api.get("url", "")).hostname in fleet_validate.LOOPBACK_HOSTS:
            impact = ("Production sign-in removes officers' installer-managed tracker access (Subspace MCP and REST "
                      "tools, signed enrolment and dispatch): setup registers a fleet with production sign-in only "
                      "when it set the fleet up for workstation pairing on its first run and AUTH_PROVIDERS is "
                      "still pairing alone.")
            require(accept_officer_tracker_access_loss,
                    f"{impact} Leave private ingress off or pass --accept-officer-tracker-access-loss.")
            say(f"WARNING: {impact}")
            break
    private_network.require_production_sign_in(environment, network)
    ingress = private_network.IngressPlan.prepare(network, INPUTS, API_PORT, IRC_PLAIN,
                                                 secret_file=secret_file, write_private=write_private, run=run)
    say(f"private workstations: {network.origin} and TLS IRC at {network.name}:{irc_tls} "
        f"(on {network.interface}, from {network.clients}); other endpoints stay on loopback")
    return ingress


def setup(args):
    global INPUTS
    INPUTS = Path(args.inputs)
    require(args.dry_run or os.geteuid() == 0, "Run subspace-setup as root (sudo).")
    require(args.demo_network_port or not (args.demo_desktop_key or args.demo_owner_invite),
            "--demo-desktop-key and --demo-owner-invite need --demo-network-port.")
    # Every run works on a private copy of the inputs: a dry run's answers, generated secrets and fleet files, a
    # database URL file it is given included, never become the next real run's, and a real run's only once the
    # installer accepts them.
    return staged_configure(args)


def prepare_configuration(args, staging, scratch, checked: Preflight | None, installer=None, post_apply=None,
                          host=None, uploads=None):
    """Check the run's inputs and plan its install, then apply it (configure) or, for a dry run, check it. host is the
    run's HostResults, which collects the files a host needs from steps it cannot repeat: the local demo's network, a
    shared IRC server's bundle, the desktop's artifacts and the privacy audit; uploads its HostInputs."""
    INPUTS.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(INPUTS, 0o700)
    saved = read_json(INPUTS / "answers.json", {})
    answers = gather(args, saved)
    check_outbound(answers)
    rear, captains = check_answers(answers)
    if answers.get("agentsview") and answers.get("agentsviewReaderUrlFile"):
        writer, reader = agentsview_external_urls(answers)
        try:
            runtime.agentsview.check_writer(writer)
            runtime.agentsview.check_reader(reader)
        except runtime.Invalid as error:
            raise SetupError(str(error)) from None
    network = private_network.Network.parse(answers.get("privateNetwork"))
    require(answers["lockdown"] or not private_network.UNIT.is_file(),
            "Remove existing private ingress with --private-network off and lockdown enabled before skipping it.")
    ingress = planned_private_ingress(
        network, answers, accept_officer_tracker_access_loss=args.accept_officer_tracker_access_loss,
    ) if network else None
    if saved.get("slug") and saved["slug"] != answers["slug"]:
        raise SetupError("The fleet ID cannot change on an installed VM. Reinstall on a fresh VM to rename it.")
    # The API has run here with its own PostgreSQL (setup writes api.env only then): its tracker is in that
    # container's volume, and setup does not move it.
    require(not (external_database(answers) and not saved.get("databaseUrlFile") and (INPUTS / "api.env").is_file()),
            "This VM's API already keeps its tracker in its own PostgreSQL, which setup does not move. To use an "
            "existing PostgreSQL, restore a dump of that database there and set up a fresh VM with "
            "--database-url-file (installer README, 'An existing PostgreSQL').")
    members = roster(answers, rear, captains)
    # The toolchains as confirmed, with this run's choices: fleet.json's toolchains and systemPackages come from it.
    record, changes = update_toolchains(args, answers)
    for line in changes:
        say(line)
    local_irc = answers["irc"] == "local"
    config_path = INPUTS / "fleet.json"
    secrets_path = INPUTS / "fleet.secrets.json"

    certificates = operator = None
    say("officer names (" + ("plain: each officer's ID is its IRC account, API name and Stargate ID" if
                             answers["officerNames"] == "plain" else "fleet-prefixed, as installed; 'subspace-setup "
                             "rename-officers' gives them plain names") + "): "
        + ", ".join(person["account"] for person in members))
    if answers.get("localDemo") and not args.dry_run:
        local_demo_api_tls(INPUTS / "fleet.secrets" / runtime.web.SECRETS)
    if local_irc and answers.get("ircAuth") == "certificate":
        ca_dir = None if args.dry_run else (INPUTS / "fleet.secrets" if answers.get("localDemo") else None)
        local_irc_tls(leaf=answers.get("localDemo", False), ca_dir=ca_dir)
    elif answers.get("ircAuth") == "certificate":
        operator = irc_operator(args)
        certificates = officer_certificates(members, generate=not args.dry_run)
        if args.dry_run:
            for line in certificate_lines(answers, certificates):
                say(line)
        if operator and args.dry_run:
            check_certificates(answers, members, certificates, operator, register=False)
    if external_database(answers):
        for line in external_plan(answers, args.migrate):
            say(line)
    enrolment = enrolment_token(args, saved) if answers.get("apiUrl") else None
    if enrolment:
        # The candidate and its dry run need the supplied token; INPUTS is still the private setup copy.
        store_enrolment_token(enrolment)
    if answers.get("apiUrl"):
        hosted_checks(answers, enrolment)
    # Before setup changes anything here, on the IRC server or in the API: every officer's name must be free there.
    problems = irc_name_problems(answers, members, certificates, operator)
    if answers.get("apiUrl"):
        problems += hosted_name_problems(answers, members, enrolment)
    elif answers["api"] and (INPUTS / "api.env").is_file() and dev_auth_enabled() and api_healthy():
        problems += local_name_problems(answers, members, api_reader(answers))
    require_names(problems)
    if checked is None:
        checked = select(answers, members, real=not args.dry_run, scratch=scratch)
    plan = checked.plan
    teams_user = plan.teams_user
    check_teams_metadata_user(answers, teams_user)
    if not args.dry_run:
        if installer is None:
            prove_sudo_inclusion(checked.config)
        # The installer lock, from here until the apply has finished: a rename hands over the one it acquired.
        cutover = InstallerCutover(checked.prepared).acquire() if installer is None else installer
        try:
            staging.require_unchanged()
            if answers.get("localDemo"):
                local_demo_network_user()
            applied = configure(args, staging, scratch, checked, answers, saved, members, ingress, certificates,
                                operator, record, cutover, host, uploads)
        finally:
            cutover.release()
        return finish_applied(applied, post_apply)
    if ingress:
        save_answers(relocated(uploads, answers))
    else:
        save_answers_keeping_ingress(relocated(uploads, answers), saved)
    if external_database(answers):
        database_checks(answers, args.migrate)
    write_fleet(config_path, checked.config)
    write_json(secrets_path, checked.private)
    if answers["agentDispatch"] and not checked.config["agentDispatch"]["enabled"]:
        say("agent dispatch needs the API, which the dry run leaves out; the real run checks it")
    ownership_check(answers, members, checked.config, checked.api_mode and checked.api_mode.registration,
                    adopt=bool(args.initiative))
    if answers["toolchains"] == "derive":
        propose_safely(checked.config, read_json(INPUTS / TOOLCHAIN_RECORD) or record, save=False)
    say("dry run complete; nothing on this VM changed")


def configure(args, staging, scratch, checked: Preflight, answers, saved, members, ingress, certificates, operator,
              record, cutover, host, uploads):
    global INPUTS, GUARD
    plan = checked.plan
    teams_user = plan.teams_user
    local_irc = answers["irc"] == "local"
    stargate_api = "api" in checked.config["stargate"]
    answers["decisionOutcomeDms"] = bool((checked.config.get("agentDispatch") or {}).get("decisionOutcomeDms"))
    secret_store = checked.store
    write_json(secret_store.path, secret_store.values)
    if checked.hook:
        irc_hook_files(checked.hook, secret_store)
    if not local_irc and (not certificates or answers.get("managedSharedIrc")):
        host.add("irc-bundle.json", json_text(irc_bundle(answers, members, secret_store, certificates)))
    if ingress:
        save_answers(relocated(uploads, answers))
    else:
        save_answers_keeping_ingress(relocated(uploads, answers), saved)
    dispatch_token = ""
    local_signing = local_signed_api(checked.config)
    revocations = scratch.revocations
    metadata = ["--operator", answers["operator"], "--protect-metadata"]
    for user in metadata_users(answers, teams_user, existing_only=True):
        metadata += ["--metadata-user", user]
    run(HERE / "lockdown.sh", "revoke-metadata", revocations, *metadata)
    with gateway_cutover(cutover, revocations):
        # Write Key Vault before publishing: if either fails, the next run reads the values back from it.
        secret_store.flush()
        # The run's inputs become the fleet's: its saved answers, any enrolment token, generated secrets and
        # certificates. From here every path is the live inputs' (the planned inputs name the copy's).
        staging.publish()
        INPUTS = staging.live
        answers = relocated(uploads, answers)
        GUARD = setup_inputs.Guard(INPUTS, INSTALL_INPUTS, staging.published)
        config_path, secrets_path = INPUTS / FLEET_CONFIG, INPUTS / FLEET_SECRETS
        if certificates:
            certificates = {person["account"]: (checked.prepared.irc_bundle_path(person["id"]),
                                               runtime.irc_fingerprint(checked.prepared.irc_bundle(person["id"]), person["id"]))
                            for person in members}
            if not answers.get("managedSharedIrc"):
                # Printed only now that the certificates they bind are the fleet's.
                for line in certificate_lines(answers, certificates):
                    say(line)
        if not ingress:
            remove_ingress(answers)
        else:
            # Never proxy the API while changing its sign-in settings, even if setup is interrupted.
            ingress.quiesce(write_private=write_private, run=run)
        try:
            runtime.provision_selected_accounts(members, plan.web, plan.history)
        except runtime.Invalid as error:
            raise SetupError(str(error)) from None
        # The listener is the run's one decision (ApiMode), the one api_up writes; signed is its planned inputs'.
        listener = checked.api_mode is not None and checked.api_mode.listener
        isolation = isolation_args(answers, members, (local_signing, listener), ingress,
                                   api_site=plan.api_site, teams_user=teams_user)
        run(HERE / "lockdown.sh", "isolate", *isolation)

        # The API and PostgreSQL come first. On a single host, Ergo keeps its history in the
        # same PostgreSQL (a second database), so the fleet installer runs once with both.
        api_block, token, enrolment = None, "", None
        if answers["api"]:
            run(HERE / "docker.sh")
            api_up(answers, secret_store, checked.hook, checked.api_mode, args.migrate)
            registration = checked.api_mode.registration  # As the planned api block (planned_api_block) has it.
            planned_api = checked.config.get("api") or {}
            if local_irc and not external_database(answers):
                history_database(secret_store, managed_agentsview(answers))
            elif local_irc:
                say("Ergo keeps IRC history in its own SQLite file on this VM, not in the existing PostgreSQL")
            if registration == "development":
                # The first sign-in to an organisation becomes its administrator, so sign the admin in first.
                token = api_token(answers)
                if external_database(answers):
                    existing_administrator(answers, token)
                # An existing database may already hold an officer's name: stop before anything is registered.
                require_names(local_name_problems(answers, members, token))
                # Only --initiative on this run adopts an initiative, and only one that exists: checked before any
                # tracker record changes.
                adopt = bool(args.initiative)
                if adopt and not initiative_row(token, answers["initiativeId"]):
                    unknown_initiative(answers, saved)
                if answers["demo"] and not answers.get("localDemo"):
                    seed_demo(answers)
                initiative = fleet_initiative(token, answers["name"], answers["slug"], answers.get("initiativeId"),
                                              adopt=adopt, hint=", or setup with --initiative "
                                              f"{answers.get('initiativeId')}; to have setup find or create one by the "
                                              "fleet's name instead, pass --initiative ''")
                if initiative:
                    answers.update(initiativeId=initiative)
                    save_answers(answers)
                api_block = {**planned_api, "initiatives": [initiative] if initiative else []}
                # Register the fleet, its channels, ships and officers now: agent dispatch signs in as the rear
                # admiral's agent record. The installer's 'fleetctl register' sends the same records again, and
                # assigns the initiative when it belongs to no fleet; setup adds this fleet to an explicitly chosen initiative.
                # The records are validated as the fleet is installed, signed access included (fleetCheckout needs it);
                # the administrator's token stays this call's own credential.
                records = register_own(token, *registration_inputs(checked, late_values(api_block, checked.private, token)))
                if initiative and (adopt or api_block.get("enrolment")):
                    adopt_initiative(token, answers["slug"], initiative, adopt=adopt)
                if api_block.get("enrolment"):
                    # Refresh the short-lived grant when installing. Existing keys stay valid and use none.
                    grant = api_call(token, "POST", f"/fleets/{answers['slug']}/enrolment-tokens",
                                     {"expiresInSeconds": 3600, "maxUses": len(members)})["token"]
                    require(re.fullmatch(runtime.ENROLMENT_TOKEN_TEXT, grant),
                            "The local API did not return a fleet enrolment token.")
                    store_enrolment_token(grant)
                    enrolment = grant
                if mints_dispatch_token(answers, registration):
                    dispatch_token = rear_admiral_token(answers, records)
            elif registration == "root":
                api_block, enrolment = provision_paired(answers, saved, checked, planned_api, bool(args.initiative))
            else:
                say("the API no longer offers development sign-in, so setup leaves its fleet registration, "
                    "initiative and demo data as they are")
                # Without development sign-in, setup writes no API settings, which dispatch needs.
                require(not dispatch_uses_api(answers),
                        "Agent dispatch needs the API's registration in the fleet's inputs, which setup writes only while "
                        "the API offers development sign-in, or on a fleet it set up for workstation pairing while "
                        "AUTH_PROVIDERS is pairing alone. Pass --no-agent-dispatch and --no-decision-outcome-dms, "
                        "and configure api and agentDispatch for the fleet installer by hand (subspace-installer/README.md, "
                        "'Agent dispatch').")

        if certificates and operator:
            # Before any officer starts, and once the API has its records: register the accounts, bind the certificates
            # and check each sign-in.
            check_certificates(answers, members, certificates, operator, register=True)

        # Setup's saved inputs and the prepared run take the same late values through runtime.completed_inputs:
        # the installer reads no live input, only its prepared stage and these values, so the guard ends here.
        late = late_values(api_block, checked.private, token, dispatch_token, enrolment)
        config, private = finished_inputs(checked, late)
        write_fleet(config_path, config)
        write_json(secrets_path, private)
        GUARD = None
        installer_apply(checked.prepared, late, cutover)
        # The install is active: no service still loads an uploaded copy the answers no longer name.
        uploads.prune(answers)

    return Applied(args, answers, members, record, ingress, operator, api_block, dispatch_token, stargate_api,
                   copy.deepcopy(config), host, checked.api_mode.registration if checked.api_mode else None)


@dataclass(frozen=True)
class Applied:
    """What a successful apply (configure) leaves the steps after it (finish_setup)."""
    args: argparse.Namespace
    answers: dict
    members: list
    record: dict
    ingress: object  # private_network.IngressPlan or None
    operator: object
    api_block: dict | None
    dispatch_token: str
    stargate_api: bool
    config: dict  # The fleet.json the apply installed, as setup wrote it: never the live file reread.
    host: object  # The run's host_upload.HostResults: its artefacts, lockdown confirmation and result bundle.
    registration: str | None  # The run's ApiMode.registration, None without an API: a paired fleet's owner's invite.


def finish_setup(applied):
    """The steps after the apply, once configure's caller has released the installer lock. The apply succeeded:
    they are outside the cutover's cleanup, and a failure here is post-activation (finish_applied). The prepared
    install's capabilities (stargate_api) are the installed generation's, which activation checked."""
    answers, installed = applied.answers, applied.config  # What was installed, which every later step goes by.
    if not answers["api"]:
        api_down()
    ownership_check(answers, applied.members, installed, applied.registration, adopt=bool(applied.args.initiative))
    if answers["toolchains"] == "derive":
        # The repositories are cloned now. Nothing proposed is installed until the person confirms it, and nothing
        # in a repository stops setup before the lockdown below.
        # The record as write_fleet left it, with what fleet.json was written with.
        propose_safely(installed, read_json(INPUTS / TOOLCHAIN_RECORD) or applied.record, save=True)
    if applied.args.verify_toolchains:
        # Each repository's basic check as a crew member; a failure is reported, never fatal.
        run(FLEET_APP / "lib/runtime.py", "verify-toolchains", check=False)

    host, ingress = applied.host, applied.ingress
    # Before the lockdown's rollback timer starts: the host confirms the lockdown only once this run has ended.
    host_artifacts(host, applied.args, answers, applied.stargate_api)
    retirement = None
    if not ingress:
        try:
            private_network.retire_account(run=run)
        except private_network.RetirementBlocked as error:
            # The proxy is stopped and isolation no longer exempts the account. Stopping now would only skip the
            # host's confirmation of this lockdown, so it rolls back, and fail every later run the same way.
            retirement = error
            say(f"WARNING: {error}")
    values = summary(answers, applied.members, applied.stargate_api, installed, applied.registration)
    channels = values["SUBSPACE_CHANNELS"].split()
    print()
    say(f"fleet {values['SUBSPACE_FLEET_NAME']} ({values['SUBSPACE_FLEET_SLUG']}) is set up.")
    say(f"Starbase is {channels[0]}; fleet command is {channels[1]}; ship channels: {' '.join(channels[2:])}.")
    if applied.api_block and applied.stargate_api and not answers.get("localDemo"):
        address = answers.get("fleetApiUrl") or f"http://{LOOPBACK}:{STARGATE_API_PORT}"
        say(f"the Subspace API records the fleet's Stargate Fleet API at {address}; the desktop app asks for the "
            "fleet's token once.")
    elif answers.get("fleetApiUrl") and not applied.stargate_api:
        say("the installed Stargate has no Fleet API, so the fleet records no Fleet API address.")
    root = applied.registration == "root"
    if answers["agentDispatch"]:
        say(f"agent dispatch is on: {DISPATCH_SUMMARY}.")
    else:
        say("agent dispatch is off; 'subspace-setup --agent-dispatch' switches it on.")
    if root and (address := paired_irc_address(answers)):
        say(pairing_setup.orders(answers["admin"], address))
    if (installed.get("agentDispatch") or {}).get("decisionOutcomeDms"):
        say("captains receive accepted or rejected decisions by private IRC message.")
    if applied.dispatch_token:
        say("WARNING: the rear admiral's development sign-in token lasts eight hours. Run setup again to renew "
            "it, or move the API to WorkOS or Entra and give the rear admiral a long-lived token "
            "(installer README, 'Agent dispatch').")
    if answers["irc"] != "local":
        say(remote_irc_next_step(answers, applied.operator))
        say(channel_history_reminder(answers))
    if not answers.get("localDemo"):
        say(f"forward these loopback ports to reach it: {values['SUBSPACE_PORTS']}")
    # The VM's memory, each engine's limits and why, limits set by hand, and swap, for the operator and their agent
    # (installer README, 'Memory limits and swap'). --captain-memory, --rear-admiral-memory and --swap change them.
    try:
        run(FLEET_APP / "lib/runtime.py", "memory-summary", check=False, timeout=15, keep_stdin=False, host=host)
    except SetupError as error:
        say(f"WARNING: {error}")
    try:
        if run(FLEET_APP / "lib/providers.sh", "status", check=False, timeout=15, keep_stdin=False, host=host):
            say("next: bring the agents online by signing CLIProxyAPI in to a provider account "
                "(INSTALL.md, 'Bring the agents online').")
    except SetupError as error:
        say(f"WARNING: {error}")
    # Made before the lockdown's rollback timer starts, and printed at the very end.
    invite, closing = first_owner_invite(answers, applied.args) if root else (None, None)
    lockdown_id = ""
    if answers["lockdown"]:
        lockdown = [HERE / "lockdown.sh", "apply", "--inbound-only", "--operator", answers["operator"]]
        for address in answers["sshFrom"]:
            lockdown += ["--ssh-from", address]
        for value in answers["allowPorts"]:
            lockdown += ["--allow-port", str(value)]
        if answers["access"] in ("tailscale", "cloudflare"):
            lockdown.append(f"--{answers['access']}")
        if ingress:
            lockdown.extend(["--private-ingress", ingress.network.firewall_target])
        lockdown_id = host.apply_lockdown(lockdown, run)
        # The relay can start only once its exact firewall rules are in place.
        if ingress:
            ingress.enable(lockdown_id, write_private=write_private, run=run)
    else:
        say("WARNING: lockdown skipped. Run 'sudo subspace-setup lockdown apply' before putting anything on this VM.")
        host.confirmation(None)
    values["SUBSPACE_LOCKDOWN_ID"] = lockdown_id
    write_private(INPUTS / "summary.env", host_upload.summary_text(values))
    host.privacy_audit("WARNING: the privacy audit found problems (FAIL lines above). Fix them before using this fleet.", say)
    run("sync")
    if retirement is not None:
        # Again last, where the summary and audit cannot scroll it away.
        say(f"WARNING: {retirement}")
    host.finish(values)
    if invite:
        # Once, on the terminal only: never in the summary, the host's results or any file.
        say(f"the owner's invite, for {answers['provisioned']['owner']['email']}: it works once, within 60 minutes. "
            f"Save it as Subspace Desktop's device-invite ({pairing_setup.DOC}):")
        print(invite, flush=True)
    elif closing:
        say(closing)
    if root and not answers["provisioned"]["inviteSettled"]:
        # Settled by the first successful run, printed or not: later runs never make one nobody asked for.
        answers["provisioned"] = {**answers["provisioned"], "inviteSettled": True}
        save_answers(answers)


def finish_applied(applied, post_apply=None):
    """finish_setup, then the caller's own post_apply step (a rename's last check), where any failure is a
    PostActivationError: the new gateway is active and stays so, and running setup (or the rename) again finishes
    the run."""
    def post_activation(step, retry):
        try:
            step()
        except PostActivationError:
            raise
        except Exception as error:
            raise PostActivationError(f"The new Stargate gateway is active, but a step after the fleet installer "
                                      f"failed: {error} {retry}") from error

    post_activation(lambda: finish_setup(applied), "Run setup again to finish; nothing was rolled back.")
    if post_apply is not None:
        post_activation(post_apply, "Nothing was rolled back.")  # Its own message says what to run again.


def remote_irc_next_step(answers, operator):
    """What is left to do on a remote IRC server once setup is done."""
    if answers.get("ircAuth") == "certificate" and not answers.get("managedSharedIrc"):
        # No password bundle exists in this mode: the officers' accounts are bound to their certificates.
        if operator:
            return (f"officers sign in to {answers['ircHost']} with certificates, which setup registered and checked "
                    "above with --irc-operator.")
        return (f"officers sign in to {answers['ircHost']} with certificates: each can sign in once the IRC server's "
                "operator has run the /NS lines printed above for it (or run setup again with --irc-operator). "
                "'sudo /opt/subspace-fleet/lib/runtime.py irc-fingerprints' prints the fingerprints again.")
    return (f"add this fleet to the shared IRC server: copy {INPUTS / 'irc-bundle.json'} there and run "
            "'sudo subspace-setup irc-server add <file>' (the host installer does this with --irc-server).")


def channel_history_reminder(answers):
    """The shared IRC server's own version and settings decide what its restart keeps, and setup cannot see them."""
    return (f"check that {answers['ircHost']} saves every channel's history, or its restarts can lose this fleet's "
            "messages: a server built from this version's subspace-irc/ does, an older one needs an update, and any "
            "other Ergo server needs a setting (installer README, 'Channel history').")


def local_demo_network_user():
    """The local demo's overlay node account (vm/local-demo-network.sh), which its API site names."""
    try:
        pwd.getpwnam(LOCAL_DEMO_NETWORK_USER)
    except KeyError:
        run("useradd", "--system", "--user-group", "--home-dir", f"/var/lib/{LOCAL_DEMO_NETWORK_USER}",
            "--shell", "/usr/sbin/nologin", LOCAL_DEMO_NETWORK_USER)
        say(f"created the local demo's overlay account {LOCAL_DEMO_NETWORK_USER} (a system account with no home), "
            "which the fleet's local demo site needs")


def local_demo_api_tls(folder):
    """The certificate for the demo API's name, in folder (a secrets directory's sites/), which the fleet's web
    server presents through the overlay."""
    certificate, key = (folder / name for name in LOCAL_DEMO_API_TLS)
    ca_cert, ca_key = local_demo_ca(folder.parent)
    if cert_chains_to_ca(certificate, key, ca_cert):
        return
    for path in (folder.parent, folder):
        path.mkdir(mode=0o700, exist_ok=True)
    issue_local_demo_leaf(ca_cert, ca_key, certificate, key,
                          "/CN=Subspace local demo api", "DNS:api.subspace.test")


def isolation_args(answers, members, access, ingress=None, *, api_site, teams_user=None):
    """Build isolation from the checked API-site decision and the provisioned officers."""
    signed, listener = access
    args = ["--operator", answers["operator"], "--protect-metadata"]
    if answers["api"] or (INPUTS / "api.env").is_file():
        # The API (development sign-in) and PostgreSQL, also through their container addresses,
        # and still after a switch to --no-api in case stopping them failed.
        args += ["--operator-only-port", str(API_PORT)]
        if api_site:
            # An api site: the web server serves the API to the site's clients.
            args += ["--port-user", f"{API_PORT}:{runtime.web.USER}"]
        if ingress:
            args += ingress.isolation_args
        if not answers.get("databaseUrlFile"):
            args += ["--operator-only-port", str(runtime.SUBSPACE_DATABASE_PORT)]  # Bundled PostgreSQL.
            if managed_agentsview(answers):
                for user in (runtime.VIEW, runtime.VIEW_READER):
                    args += ["--port-user", f"{runtime.SUBSPACE_DATABASE_PORT}:{user}"]
        if dispatch_uses_api(answers) or signed:
            # Agent dispatch: Stargate's gateway polls the API as the rear admiral. Agents never reach this port.
            args += ["--port-user", f"{API_PORT}:{runtime.GATEWAY}"]
        # Keep the legacy port restricted even when it is off. Admit officers only while setup enables it.
        args += ["--operator-only-port", str(AGENT_API_PORT)]
        if listener:
            for user in officer_users(members):
                args += ["--port-user", f"{AGENT_API_PORT}:{user}"]
    for user in metadata_users(answers, teams_user):
        args += ["--metadata-user", user]
    return args


def officer_users(members):
    """Configured officers whose Linux accounts belong to the fleet."""
    users = []
    for person in members:
        user, home = runtime.officer_account(person)
        try:
            current = pwd.getpwnam(user)
        except KeyError:
            continue
        if runtime.account_matches(user, home, current):
            users.append(user)
    return users


def check_teams_metadata_user(answers, user):
    require(not user or not answers.get("keyVault") or user == runtime.GATEWAY,
            "Teams signs in through Stargate's gateway user, which here is the rear admiral's own user, so "
            "the rear admiral could use the VM's Key Vault identity. Use an OpenCode rear admiral, or keep "
            "Key Vault and Teams on separate VMs.")


def metadata_users(answers, teams_user, *, existing_only=False):
    """Users besides root and the operator that may reach the cloud metadata service."""
    users = [user for user in answers.get("metadataUsers", []) if user != teams_user]
    if teams_user:
        users.append(teams_user)
    existing = []
    for user in dict.fromkeys(users):
        try:
            pwd.getpwnam(user)
        except KeyError:
            if not existing_only:
                raise SetupError(f"The metadata user {user} does not exist on this VM.") from None
        else:
            existing.append(user)
    return existing


# Rename ----------------------------------------------------------------------

# Stargate's subspaceAgents state for the shared gateway: <dataDirectory>/subspace-agents, <name>.pem per officer.
GATEWAY_KEYS = runtime.STATE / "gateway" / "data" / "subspace-agents"


def rename_parser():
    parser = argparse.ArgumentParser(
        prog="subspace-setup rename-officers",
        description="Give an installed fleet's officers their plain names: each officer's ID becomes its IRC account "
                    "and nick, its Subspace API agent name and its ship channel (#<captain-id>), as a new fleet "
                    "has them. Safe to run again after a failure. See 'Officer names' in the installer README.")
    parser.add_argument("--dry-run", action="store_true", help="check and print the plan, changing nothing")
    for flag, text in (("--irc-operator", "an IRC operator's name (OPER) with NickServ's accreg capability, to "
                        "register the new accounts and bind their certificates"),
                       ("--irc-operator-password-file", "a root-only file (mode 0600) with that operator's password"),
                       ("--irc-operator-account", "an IRC account the operator's connection signs in to first"),
                       ("--irc-operator-account-password-file", "a root-only file with that account's password"),
                       ("--api-admin-token-file", "a root-only file (mode 0600) with a bearer token of an "
                        "administrator of the hosted Subspace API, which renames the agent records in place "
                        "(PUT /api/v1/agents/{id}); read for this run only, never printed or saved"),
                       ("--crew-names", "names for the crew of captains already installed, as for setup: needs a "
                        "Stargate whose crew plugin lets a crew member's name differ from its ID")):
        parser.add_argument(flag, help=text)
    parser.add_argument("--no-api-records", action="store_true",
                        help="for a fleet with no Subspace API on this VM and no hosted one: no Subspace API keeps "
                             "this fleet's agent records (not one installed with --api-target), so only IRC and "
                             "Stargate are renamed")
    parser.add_argument("--inputs", default=str(INPUTS), help=argparse.SUPPRESS)
    return parser


def installed_plan(answers):
    """The installed fleet's officers and their renames: [(person, old account, new account, old API name,
    new API name, old ship channel, new ship channel)], from the fleet's own inputs."""
    config = read_json(INPUTS / "fleet.json", {}) or {}
    people = [config.get("rearAdmiral") or {}, *(config.get("captains") or [])]
    require(all(isinstance(person, dict) and NAME_ID.fullmatch(str(person.get("id", ""))) for person in people),
            "Set the fleet up first: its inputs have no officers.")
    renamed = (answers.get("officerRename") or {}).get("from", {})
    plan = []
    for index, person in enumerate(people):
        old = renamed.get(person["id"]) or person.get("account") or officer_account(answers, person["id"])
        old_api = (person["name"] if index == 0 else old)
        channel = None if index == 0 else (standard_channels.ship(answers["slug"], person["id"]),
                                           standard_channels.ship(answers["slug"], person["id"], plain=True))
        plan.append((person, old, person["id"], old_api, person["id"], channel))
    return plan


def staged_bundle(agent_id):
    """The existing staged certificate for an officer's new account, or None."""
    path = INPUTS / "rename" / agent_id / runtime.IRC_CLIENT_PEM
    return path if path.exists() else None


def copy_gateway_key(old, new):
    """Give Stargate's key bundle and enrolment record for an officer's old API name its new name too, so the
    gateway keeps the officer's enrolled key under the new name (a copy: the old files stay until removed)."""
    for suffix in (".pem", ".pem.enrolment.json"):
        source, target = GATEWAY_KEYS / f"{old}{suffix}", GATEWAY_KEYS / f"{new}{suffix}"
        if not source.is_file() or source == target:
            continue
        if target.exists():
            require(target.read_bytes() == source.read_bytes(),
                    f"{target} exists with other contents than {source}. Move it aside, then run the rename again.")
            continue
        info = source.stat()
        with tempfile.NamedTemporaryFile(dir=GATEWAY_KEYS, delete=False) as handle:
            os.fchmod(handle.fileno(), 0o600)
            os.fchown(handle.fileno(), info.st_uid, info.st_gid)
            handle.write(source.read_bytes())
            temporary = handle.name
        os.replace(temporary, target)
        say(f"copied Stargate's {source.name} to {target.name}")


def check_switch(answers, scratch, *, dry_run, certificates=None):
    """Check the rename's last step, the switch (setup's run with the new names), before the rename changes
    anything, with the code and checks the switch itself runs. answers are the switch's: plain names, and any new
    crew names with the crew's kept IDs. They are read and checked as setup reads and checks them, and the
    fleet.json and secrets setup then hands the fleet installer are checked by the fleet installer's validation,
    then by its own dry run (crew names across the fleet, pinned sessions, a new captain's crew, repositories). It
    works on a private copy of the fleet's inputs, staging the source in scratch (the rename's Scratch). Returns the
    checked switch, staged for the real one, and its crew plan."""
    global INPUTS
    original = INPUTS
    with tempfile.TemporaryDirectory(prefix="subspace-setup-rename-check-") as folder:
        INPUTS = Path(folder) / "inputs"
        if original.is_dir():
            shutil.copytree(original, INPUTS, symlinks=True)
        for officer, bundle in (certificates or {}).items():
            path = INPUTS / "fleet.secrets" / officer / runtime.IRC_CLIENT_PEM
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            write_private(path, bundle.read_text())
        try:
            args = parse_args(["--non-interactive"])
            switch = gather(args, copy.deepcopy(answers), renaming=True)  # A private copy: gather fills it in.
            rear, captains = check_answers(switch)
            members = roster(switch, rear, captains)
            update_toolchains(args, switch)
            try:
                if switch.get("apiUrl"):
                    hosted_checks(switch, None)
                checked = select(switch, members, real=not dry_run, scratch=scratch, renaming=True)
                if not dry_run:
                    check_teams_metadata_user(switch, checked.plan.teams_user)
            except SetupError as error:
                raise SetupError(f"{error} The rename stops here. Nothing was changed.") from None
        finally:
            INPUTS = original
    crews = checked.plan.crew
    if not crews:
        return checked, []
    return checked, ["crew after the switch, by ship (name, ID, model family and slot):"] + [
        f"  {person['name']}: " + "; ".join(f"{worker['name']} ({worker['id']}, {slot_label(worker['slot'])})"
                                            for worker in person["crew"]) for person in crews]


def rename_officers(argv):
    """subspace-setup rename-officers: move an installed fleet from fleet-prefixed officer names to plain ones, and
    name the crew of installed captains where the installed Stargate allows it.

    The rename is recorded in answers.json (officerRename): "from", the old names, before anything changes; the
    plain names once IRC and the API have them; "switched" only once setup has run with them and, with certificate
    sign-in, every installed certificate signs in as its new account. Until then every run resumes at that last
    step, and only then does it print what is left to remove."""
    global INPUTS, GUARD
    args = rename_parser().parse_args(argv)
    INPUTS = Path(args.inputs)
    require(args.dry_run or os.geteuid() == 0, "Run subspace-setup as root (sudo).")
    with setup_lock(), tempfile.TemporaryDirectory(prefix="subspace-rename-source-") as folder:
        if not args.dry_run:
            guard_engineer_grant()
        scratch = Scratch(folder)
        if not args.dry_run:
            scratch.capture_installed()
        try:
            return rename(args, scratch)
        finally:
            GUARD = None


def rename_subjects(plan, record, call):
    rows = {str(row.get("ircNick", "")).lower(): row for row in fleet_records.agents(call)}
    subjects = dict(record.get("subjects") or {})
    for person, old, new, *_ in plan:
        row = rows.get(old.lower()) or rows.get(new.lower()) or {}
        if subject := row.get("serviceTokenClientId"):
            subjects.setdefault(person["id"], subject)
    return {**record, "subjects": subjects}


def rename(args, scratch):
    """rename-officers, with the setup lock held: its checks, which change nothing (all a dry run does), then, with
    the installer lock acquired, its changes and the switch, which releases the lock once its apply has finished."""
    global GUARD
    baseline = setup_inputs.tree(INPUTS)  # The one snapshot the rename and its switch both go by.
    answers = read_json(INPUTS / "answers.json", {})
    require(answers.get("slug"), "Set the fleet up first.")
    crew = rename_crew(answers, args.crew_names) if args.crew_names else {}
    record = answers.get("officerRename") or {}
    plan = installed_plan(answers)
    officers = answers.get("officerNames") != "plain"
    # Renamed in IRC and the API, but setup has not yet finished a run with the new names.
    pending = not officers and bool(record.get("from")) and not record.get("switched")
    if not (officers or pending or crew):
        say("this fleet's officers already have plain names" + (f" (renamed from {', '.join(record['from'].values())})"
                                                               if record.get("from") else "") + ".")
        for line in rename_cleanup(answers, plan, record):
            say(line)
        return
    members = [{"id": person["id"], "name": person["name"], "account": new} for person, _, new, *_ in plan]
    # The answers the switch runs setup with: plain names, and any new crew names with the crew's kept IDs.
    plain = {**answers, "officerNames": "plain",
             **{key: {**(answers.get(key) or {}), **values} for key, values in crew.items()}}
    hosted = bool(answers.get("apiUrl"))
    local_api = answers.get("api") and not hosted and (INPUTS / "api.env").is_file()
    certificate = answers.get("irc") == "remote" and answers.get("ircAuth") == "certificate"
    staged, operator, admin, local_token, unasked = {}, None, None, None, False
    if officers:
        say(f"renaming fleet {answers['slug']}'s officers to plain names:")
        for person, old, new, old_api, new_api, channel in plan:
            say(f"  {person['name']}: IRC account {old} -> {new}; API agent {old_api} -> {new_api}"
                + (f"; ship channel {channel[0]} -> {channel[1]}" if channel else ""))
        require(hosted or local_api or args.no_api_records,
                f"Fleet {answers['slug']} has no Subspace API on this VM and no hosted API (--api-url), so this VM "
                "cannot rename its agent records. If another fleet's API keeps them (a fleet installed with "
                "--api-target, or registered there by hand), renaming here would leave those records under the old "
                "names, and the next registration would refuse the new names or add duplicate officers: the rename "
                "does not reach another fleet's API, so keep this fleet's fleet-prefixed names. If no Subspace API "
                "keeps this fleet's records, run the rename again with --no-api-records. Nothing was changed.")
        require(not local_api or dev_auth_enabled(),
                "The Subspace API on this VM no longer offers development sign-in, which setup renames its agent "
                "records with. Keep the fleet's fleet-prefixed names. Nothing was changed.")
    elif pending:
        say(f"fleet {answers['slug']}'s officers have their plain names on IRC and in the API, but setup has not yet "
            "finished a run with them: this run does that, then checks the installed certificates")
    if officers:
        if hosted and args.api_admin_token_file:
            admin = bearer_token_file(args.api_admin_token_file, "--api-admin-token-file", "API administrator token")
            record = rename_subjects(plan, record, lambda method, path, body: hosted_call(answers["apiUrl"], admin, method, path, body))
        elif local_api and not args.dry_run:
            local_token = api_token(answers, existing_only=True)
            record = rename_subjects(plan, record, lambda method, path, body: api_call(local_token, method, path, body))
        plain["officerRename"] = record
    # Validate the selected switch before rename probes use the proposed names. Prepare the eventual certificates
    # privately first; the installer must not capture the old officers' bundles when it checks the new names.
    checked_bundles = {}
    if officers and certificate and not args.dry_run:
        for person, _, new, *_ in plan:
            officer = person["id"]
            bundle = staged_bundle(officer)
            if bundle is None:
                bundle = scratch.bundles / officer / runtime.IRC_CLIENT_PEM
                bundle.parent.mkdir(mode=0o700, parents=True)
                write_private(bundle, runtime.new_irc_bundle(new))
            checked_bundles[officer] = bundle
    checked, lines = check_switch(plain, scratch, dry_run=args.dry_run, certificates=checked_bundles)
    for line in lines:
        say(line)
    if officers:
        require(not hosted or admin or args.dry_run,
                f"This fleet uses the hosted Subspace API at {answers.get('apiUrl')}, whose agent records only an "
                "administrator may rename: pass --api-admin-token-file with a token of an administrator of that API. "
                "Nothing was changed.")
        operator = irc_operator(args)
        # Once prepare has checked them, the stage's bundle bytes are the proposed identities, whatever happens to
        # the files it read; a dry run has no stage and reads the saved ones.
        staged = ({officer: checked.prepared.irc_bundle_path(officer) for officer in checked_bundles}
                  if checked_bundles else {person["id"]: staged_bundle(person["id"])
                                           for person, _, new, *_ in plan if certificate})
        # Every new name must be free on the IRC server and in the API, or this fleet's own. The installed
        # identities (current) answer for the old names.
        current = [INPUTS / "fleet.secrets" / person["id"] / runtime.IRC_CLIENT_PEM for person, *_ in plan]
        problems = irc_name_problems(plain, members, None, operator, staged, current)
        own = {person["id"]: {old} for person, old, *_ in plan}
        if hosted and admin:
            call = lambda method, path, body: hosted_call(answers["apiUrl"], admin, method, path, body)  # noqa: E731
            wanted = [(name, nick, {nick, *own[person["id"]]})
                      for (_, name, nick, _), person in zip(officer_records(plain, members), members, strict=True)]
            problems += fleet_records.taken_names(fleet_records.agents(call), answers["slug"], wanted,
                                                  fleet_records.usernames(call))
        elif hosted:
            unasked = True
            say("names: without --api-admin-token-file the hosted Subspace API was not asked about the new names")
        elif local_api and api_healthy():
            problems += local_name_problems(plain, members, api_reader(answers), own)
        elif local_api:
            unasked = True
            say("names: the Subspace API on this VM is not running, so it was not asked about the new names")
        require(not problems, "Cannot rename: " + "; ".join(problems) + ". An officer's ID is its plain name and "
                "cannot change here; free the name on the IRC server or in the API, or keep the fleet's prefixed "
                "names. Nothing was changed.")
    if args.dry_run:
        if officers:
            steps = []
            if certificate:
                steps.append("makes a new IRC certificate for each new account and "
                             + ("registers it with --irc-operator" if operator else "prints the NickServ lines to "
                                "register it"))
            elif answers.get("irc") == "remote":
                steps.append("writes the fleet's IRC bundle with the new accounts and stops until they sign in")
            if hosted or local_api:
                steps.append("renames the API agent records in place and moves the ship channels")
            say("dry run: " + ("the API was not asked, so its names are unchecked; the other checks found the new "
                               "names free. " if unasked else "the names are free. ")
                + "The real run " + ", then ".join([*steps, "runs setup again with the new names"])
                + ". Nothing on this VM changed.")
        else:
            say("dry run: the real run runs setup again with the new names. Nothing on this VM changed.")
        return
    prove_sudo_inclusion(checked.config)
    cutover = InstallerCutover(checked.prepared).acquire()
    try:
        # The inputs as the rename read them before its prepare, checked under the installer lock before its first
        # write; from here its writes are tracked (guarded), and the switch publishes against that same baseline.
        GUARD = setup_inputs.Guard(INPUTS, (".",), baseline)
        try:
            GUARD.check()
        except setup_inputs.Refused as error:  # Changed, or an entry that is no plain file or folder.
            raise SetupError(f"{error} The rename stops here. Nothing was changed.") from None
        if officers and certificate:
            # Saved for a resumed rename: the very bytes prepare checked, which registration and the switch use too.
            for officer in checked_bundles:
                destination = INPUTS / "rename" / officer / runtime.IRC_CLIENT_PEM
                bundle = staged[officer].read_text()
                if not destination.is_file() or destination.read_text() != bundle:
                    destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                    write_private(destination, bundle)
        checked.store.flush()
        write_json(checked.store.path, checked.store.values)
        if crew:
            for key in ("crewNames", "crewIds"):
                answers.setdefault(key, {}).update(crew[key])
            save_answers(answers)
        if officers:
            answers["officerRename"] = record = {**record, "from": {person["id"]: old for person, old, *_ in plan}}
            save_answers(answers)
            # 1. IRC: the new accounts, while the officers keep signing in to the old ones.
            if certificate:
                rename_irc_certificates(answers, plan, staged, operator)
            elif answers.get("irc") == "remote":
                rename_irc_passwords(answers, members, checked.store)
            require_audit_access(answers, checked)
            # 2. The API's agent records, in place, and the ships' channels.
            renames = [{"old": old, "name": new_api, "nick": new, "channel": channel}
                       for _, old, new, _, new_api, channel in plan]
            if hosted:
                fleet_records.rename(
                    lambda method, path, body: hosted_call(answers["apiUrl"], admin, method, path, body),
                    answers["slug"], renames, say=say)
                for _, _, _, old_api, new_api, _ in plan:
                    copy_gateway_key(old_api, new_api)
            elif local_api:
                fleet_records.rename(lambda method, path, body: api_call(local_token, method, path, body),
                                     answers["slug"], renames, say=say)
            # 3. The new certificates, kept beside the old ones for a rollback.
            for person, *_ in plan:
                if staged.get(person["id"]):
                    current = INPUTS / "fleet.secrets" / person["id"] / runtime.IRC_CLIENT_PEM
                    previous = INPUTS / "rename" / person["id"] / "irc-client.previous.pem"
                    if current.is_file() and current.read_text() != staged[person["id"]].read_text() \
                            and not previous.exists():
                        write_private(previous, current.read_text())
                    write_private(current, staged[person["id"]].read_text())
            answers["officerNames"] = "plain"
            save_answers(answers)
        # 4. Switch: the fleet's inputs, Stargate, the officers' configuration and the summary, as a re-run does. A run
        # that stops here, or whose certificates do not sign in yet, is resumed from here by the next one.
        say("running setup with the new names")
        baseline, GUARD = GUARD.snapshot(), None
        # The rename's last check runs after the switch's own steps, a failure of either post-activation (exit 76).
        staged_configure(parse_args(["--non-interactive"]), checked=checked, installer=cutover, baseline=baseline,
                         post_apply=(lambda: finish_rename(plan)) if officers or pending else None)
    finally:
        cutover.release()


def finish_rename(plan):
    """The rename's last check: with certificate sign-in, every installed certificate signs in as its officer's new
    account. Only then is the rename recorded as switched, and what is left to remove printed."""
    answers = read_json(INPUTS / "answers.json", {})
    if answers.get("irc") == "remote" and answers.get("ircAuth") == "certificate":
        host, port, ca = answers["ircHost"], answers["ircPort"], answers.get("ircCa")
        wrong = []
        for person, _, new, *_ in plan:
            bundle = FLEET_ETC / "irc-certs" / f"{person['id']}.pem"
            try:
                signed = irc_accounts.check_login(host, port, ca, str(bundle)) if bundle.is_file() else None
            except irc_accounts.IrcError as error:
                raise SetupError(f"{error} The rename is not finished: run 'sudo subspace-setup rename-officers' "
                                 "again once the IRC server answers.") from None
            say(f"{new}: the installed certificate {'signs in as ' + signed if signed else 'does not sign in'}")
            if (signed or "").lower() != new.lower():
                wrong.append(new)
        require(not wrong, f"The installed certificate of {', '.join(wrong)} does not sign in as the new account on "
                f"{host}, so the rename is not finished: keep the old accounts. Check the new accounts' certificates "
                "there (NickServ CERT LIST), then run 'sudo subspace-setup rename-officers' again, which runs setup "
                "with the new names and checks again.")
    answers["officerRename"] = {**(answers.get("officerRename") or {}), "switched": True}
    save_answers(answers)
    for line in rename_cleanup(answers, plan, answers["officerRename"]):
        say(line)


def rename_crew(answers, value):
    """--crew-names for installed captains: each crew member keeps its ID, so its sessions, worktrees and queued
    tasks stay, and takes the new name. Needs a Stargate whose crew plugin lets the two differ."""
    config = read_json(INPUTS / "fleet.json", {}) or {}
    installed = {person["id"]: person for person in config.get("captains", []) if isinstance(person, dict)}
    named = parse_crew_names(value, answers)
    ids = {}
    for captain_id in named:
        person = installed.get(captain_id) or {}
        current = {**{slot: slot_label(slot) for slot in crew_slots(answers, captain_id)}, **(person.get("crewNames") or {})}
        ids[captain_id] = {slot: (person.get("crewIds") or {}).get(slot) or runtime.crew_id(name)
                           for slot, name in current.items()}
    check_crew_answers({**answers, "crewNames": {**(answers.get("crewNames") or {}), **named}},
                       [ident(answers["rearAdmiral"], "Rear admiral"),
                        *(ident(name, "Captain") for name in answers["captains"])])
    return {"crewNames": named, "crewIds": ids}


def rename_irc_certificates(answers, plan, staged, operator):
    """Register each new account and bind the officer's new certificate, or print the lines that do; stop until
    every new certificate signs in as its new account. The old accounts keep their certificates meanwhile:
    Ergo binds a certificate fingerprint to one account only, so each new account gets a certificate of its own."""
    host, port, ca = answers["ircHost"], answers["ircPort"], answers.get("ircCa")
    certificates = {new: (staged[person["id"]], runtime.irc_fingerprint(staged[person["id"]].read_text(),
                                                                        str(staged[person["id"]])))
                    for person, _, new, *_ in plan}
    if operator:
        check_certificates(answers, None, certificates, operator, register=True)
        return
    missing = []
    try:
        for account, (path, fingerprint) in certificates.items():
            if irc_accounts.check_login(host, port, ca, str(path)) != account:
                missing.append((account, fingerprint))
    except irc_accounts.IrcError as error:
        raise SetupError(str(error)) from None
    if not missing:
        say("every new account signs in with its new certificate")
        return
    say(f"register the new accounts on {host} as an IRC operator with NickServ's accreg capability:")
    registered = registered_accounts()
    for account, fingerprint in missing:
        # An account an earlier run registered, and stopped before binding, needs only its certificate.
        if registered.get(account) != fingerprint:
            say(f"  /NS SAREGISTER {account}")
        say(f"  /NS CERT ADD {account} {fingerprint}")
    raise SetupError("The new IRC accounts are not registered yet. Send the lines above (or run rename-officers "
                     "again with --irc-operator), then run 'sudo subspace-setup rename-officers' again. The officers "
                     "keep signing in to their old accounts; nothing else was changed.")


def require_audit_access(answers, checked):
    """Once the new accounts are bound, and before the API records or the gateway change: the rear admiral's new
    identity signs in and can join the remote Fleet Audit channel (runtime.check_remote_audit with join), a refused
    sign-in reported apart from a refused channel."""
    if answers.get("irc") != "remote":
        return
    prior = runtime.installed_fleet_config(FLEET_ETC / "fleet.json")
    unchanged = "Nothing in the API or the gateway was changed; run 'sudo subspace-setup rename-officers' again."
    try:
        cfg = runtime.validate(checked.config, checked.private, check_files=False, installed=prior)
        if not cfg["irc"]["auditChannel"]:
            return
        officer = cfg["members"][0]["id"]
        bundles = {}
        if cfg["irc"]["auth"] == "certificate":
            bundle = checked.prepared.irc_bundle(officer)
            require(bundle is not None, "The prepared rear admiral certificate is missing.")
            bundles[officer] = bundle
        runtime.require_audit_join(cfg, runtime.audit_signer(cfg, bundles, installed=False))
    except runtime.Invalid as error:
        raise SetupError(f"{error} {unchanged}") from None
    say(f"{cfg['members'][0]['account']} signs in and can join the Fleet Audit channel {cfg['irc']['auditChannel']}")


def rename_irc_passwords(answers, members, store):
    """A shared IRC server that seeds accounts from each fleet's bundle: write the bundle with the new accounts
    and stop until they sign in with their passwords. The old accounts stay in Ergo until dropped."""
    plain = {**answers, "officerNames": "plain"}
    bundle = irc_bundle(plain, members, store)
    host, port, ca = answers["ircHost"], answers["ircPort"], answers.get("ircCa")
    missing = [row["name"] for row in bundle["accounts"]
               if not irc_accounts.check_password(host, port, ca, row["name"], row["password"])]
    if missing:
        raise SetupError(f"{', '.join(missing)} cannot sign in to {host} yet. Add the fleet's new bundle there: copy "
                         f"{INPUTS / 'irc-bundle.json'} to the IRC server and run 'sudo subspace-setup irc-server add "
                         "<file>' (running the host installer again does it), then run 'sudo subspace-setup "
                         "rename-officers' again. The officers keep their old accounts meanwhile.")
    say("every new account signs in with its password")


def rename_cleanup(answers, plan, record):
    """What is left once the officers run under their plain names: steps outside the installer, and how to
    remove the old names once the new ones are verified."""
    old = record.get("from") or {}
    if not old:
        return []
    olds = [old[person["id"]] for person, *_ in plan if old.get(person["id"]) and old[person["id"]] != person["id"]]
    lines = ["once the officers are on IRC under their new names and the desktop shows their ships:"]
    if answers.get("irc") == "remote":
        lines += [f"  - on {answers['ircHost']}, if its Subspace API sign-in hook lists local-only accounts "
                  "(IRC_AUTH_LOCAL_ACCOUNTS), add " + " ".join(person["id"] for person, *_ in plan)
                  + " there and restart the IRC server; take the old names out when you drop them",
                  "  - drop the old accounts as an IRC operator: " + "; ".join(f"/NS ERASE {name}" for name in olds),
                  "  - the old ship channels (" + ", ".join(channel[0] for *_, channel in plan if channel)
                  + ") stay with their history; drop or unregister them with ChanServ when no longer needed"]
    else:
        lines.append("  - the fleet's Ergo keeps the old accounts; drop them as its operator with /NS ERASE "
                     + ", ".join(olds))
    if answers.get("apiUrl"):
        lines.append(f"  - Stargate kept the old key files beside the new ones in {GATEWAY_KEYS} ("
                     + ", ".join(f"{row[3]}.pem" for row in plan if row[3] != row[4]) + "); remove them")
    lines += ["  - the API keeps each old IRC nick retired for its own agent: no one else can take it",
              "  - desktops: run the host installer again (or update Settings > Channels) for the new ship channels"]
    return lines


def irc_secret(name):
    store = read_json(INPUTS / "generated-secrets.json", {})
    answers = read_json(INPUTS / "answers.json", {})
    require(answers.get("irc", "local") == "local",
            "This fleet uses a shared IRC server, which holds the human accounts. Ask it with "
            "'sudo subspace-setup irc-server secret <account>' on that host.")
    names = {"irc-admin": f"irc-{answers.get('admin', '')}", "irc-operator": "irc-operator"}
    value = store.get(names[name])
    require(value, "That secret has not been generated yet. Run setup first.")
    return value


DEV_SIGN_IN_ONLY = ("The Subspace API on this VM does not offer development sign-in, which this command needs: a "
                    "fleet set up with workstation pairing has none.")


def print_token(_args):
    answers = read_json(INPUTS / "answers.json", {})
    require(answers.get("api"), "The Subspace API is not set up on this VM.")
    require(dev_auth_enabled(), DEV_SIGN_IN_ONLY)
    sys.stdout.write(api_token(answers) + "\n")


def main(argv):
    if argv and argv[0] == "secret":
        parser = argparse.ArgumentParser(prog="subspace-setup secret")
        parser.add_argument("name", choices=["irc-admin", "irc-operator"])
        sys.stdout.write(irc_secret(parser.parse_args(argv[1:]).name) + "\n")
    elif argv and argv[0] == "token":
        print_token(argv[1:])
    elif argv and argv[0] == "irc-bundle":
        bundle = INPUTS / "irc-bundle.json"
        answers = read_json(INPUTS / "answers.json", {})
        require(answers.get("ircAuth") != "certificate" or answers.get("managedSharedIrc"),
                "This fleet's officers sign in with certificates, so it has no password bundle for a shared server.")
        require(bundle.is_file(), "This fleet uses local IRC, so it has no bundle for a shared server.")
        sys.stdout.write(bundle.read_text())
    elif argv and argv[0] == "fleet-registration":
        answers = read_json(INPUTS / "answers.json", {})
        require(answers.get("slug"), "Set the fleet up first.")
        sys.stdout.write(json.dumps(fleet_registration(answers), indent=2) + "\n")
    elif argv and argv[0] == "register-fleet":
        if argv[1:] == ["--check"]:
            registration_ready()
            say("this VM's API can register further fleets")
            return
        require(argv[1:] == ["-"], "Usage: subspace-setup register-fleet - < registration.json | --check")
        try:
            registration = json.loads(sys.stdin.read())
        except ValueError:
            raise SetupError("The fleet registration is not valid JSON.") from None
        register_fleet(registration)
    elif argv and argv[0] == "register-fleet-services":
        register_fleet_services(argv[1:], sys.stdin.buffer)
    elif argv and argv[0] == "rename-officers":
        rename_officers(argv[1:])
    elif argv and argv[0] == "toolchains":
        toolchains_command(argv[1:])
    elif argv and argv[0] == "edit":
        edit_inputs(argv[1:])
    elif argv and argv[0] == "demo":
        answers = read_json(INPUTS / "answers.json", {})
        require(answers.get("api"), "The Subspace API is not set up on this VM.")
        require(not external_database(answers), "Demo data is fictional and never goes into a database the installer "
                "did not create, such as this API's existing PostgreSQL.")
        require(dev_auth_enabled(), DEV_SIGN_IN_ONLY)
        api_token(answers)
        seed_demo(answers)
    else:
        if argv and argv[0] == "setup":
            argv = argv[1:]
        setup(parse_args(argv))


def cli(argv):
    """subspace-setup's exit status: 76 (runtime.POST_ACTIVATION_EXIT) once the new gateway is active and a later
    step failed, as the fleet installer's own; 1 for any other refusal or failure; 130 when interrupted."""
    try:
        main(argv)
    except PostActivationError as error:
        print(f"subspace-setup: {error}", file=sys.stderr)
        return runtime.POST_ACTIVATION_EXIT
    except (SetupError, setup_inputs.Refused, private_network.PrivateNetworkError) as error:
        print(f"subspace-setup: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(cli(sys.argv[1:]))
