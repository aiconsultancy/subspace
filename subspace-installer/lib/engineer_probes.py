"""Read the installed fleet's health inputs and probe its service endpoints."""

from dataclasses import dataclass
from enum import Enum
import json
from pathlib import Path
import re
from urllib.parse import urlsplit

from irc_client import server_socket


ETC = Path("/etc/subspace-fleet")
APP = Path("/opt/subspace-fleet")
GATEWAY = "subspace-fleet-gateway.service"
PROXY = "subspace-fleet-proxy.service"
REAPPLY = "subspace-fleet-engineer-reapply.service"
SELF = {"subspace-fleet-engineer.service", "subspace-fleet-engineer-model.service", REAPPLY}
UNIT = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,155}\.(?:service|timer)")
SLUG = re.compile(r"[a-z0-9][a-z0-9-]{0,34}")
ACCOUNT = re.compile(r"[a-zA-Z][a-zA-Z0-9_-]{0,31}")
# The names of a pass's checks, as the journal, status and reports show them.
CONFIG = "fleet config"
INSTALLER = "installer locks"
GATEWAY_CHECK = "gateway endpoint"
PROXY_CHECK = "model proxy"
API_CHECK = "Subspace API"
OFFICER_CHECK = "officer request"
IRC_CHECK = "IRC"
# Endpoint checks whose failure is itself a fault to report.
REPORTED_CHECKS = (IRC_CHECK, API_CHECK, OFFICER_CHECK)
# A unit that is restored only once a further check passes: the gateway serves the officers' requests.
DEPENDENT_CHECKS = {GATEWAY: OFFICER_CHECK}
INVALID_LOAD = {"not-found", "bad-setting", "error"}
ENABLED = {"enabled", "enabled-runtime"}
DISABLED = {"disabled", "masked", "masked-runtime"}


class Action(str, Enum):
    """What the Engineer does about a fault. The journal stores the value."""
    RELOAD = "reload"
    RESTART = "restart"
    START = "start"
    REAPPLY = "reapply"
    ESCALATE = "escalate"
    OBSERVE = "observe"
    MODEL = "model"  # Journal action for the separate model worker; not a systemctl verb.


# The systemctl verb for each action it carries out on a unit; reload reloads systemd's own definitions.
SYSTEMCTL_VERBS = {Action.RELOAD: "daemon-reload", Action.RESTART: "restart", Action.START: "start"}
# The next action once an action has failed to restore its target. A failed reapply escalates to a novel fault.
NEXT_STEP = {Action.RELOAD: Action.REAPPLY, Action.RESTART: Action.REAPPLY, Action.START: Action.REAPPLY,
             Action.REAPPLY: Action.ESCALATE}
# Actions that only record and report: nothing is changed on the VM.
OBSERVED = {Action.OBSERVE, Action.ESCALATE}


@dataclass(frozen=True)
class Fault:
    key: str
    observed: str
    cause: str
    action: Action = Action.OBSERVE


class RepairStatus(Enum):
    APPLIED = "applied"
    FAILED = "failed"
    BUSY = "busy"  # Another installer held its lock; nothing was changed and no attempt is used.


class LockState(Enum):
    """Whether an installer holds its lock, so the Engineer and its model worker leave the VM alone."""
    FREE = "free"
    HELD = "held"
    UNKNOWN = "unknown"  # The check itself failed, for example sudo refused or timed out.


@dataclass(frozen=True)
class Repair:
    status: RepairStatus
    reason: str | None = None


@dataclass(frozen=True)
class ScanResult:
    """One pass's observations: each monitored unit's health, each endpoint check, the installed inputs, faults."""
    units: dict
    endpoints: dict
    config_ok: bool
    faults: dict

    def checks(self):
        return {**self.units, **self.endpoints, CONFIG: self.config_ok}

    def covers(self, key):
        """Whether this pass looked at key, so a key it did not see is reported as not checked."""
        return key in self.units or key in self.endpoints or key in self.faults or key == CONFIG


class Skip:
    """A unit left stopped on purpose: neither healthy nor faulty, and not probed."""


SKIP = Skip()


def number(value):
    return int(value) if value and value.isascii() and value.isdecimal() and len(value) < 20 else 0


def start_timeout(value):
    # systemctl formats timespans such as "1min 30s"; zero and infinity disable the deadline.
    seconds = {"w": 604800, "d": 86400, "h": 3600, "min": 60, "s": 1, "ms": .001, "us": .000001}
    tokens = re.findall(r"([0-9]{1,12})(w|d|h|min|s|ms|us)(?: |$)", value or "")
    if " ".join(amount + unit for amount, unit in tokens) != value:
        return number(value) / 1e6
    return sum(int(amount) * seconds[unit] for amount, unit in tokens)


def classify(name, props, now):
    """What a unit's systemd properties mean: SKIP, a Fault, or None when it is healthy. now is the monotonic clock
    in seconds; systemd gives StateChangeTimestampMonotonic in microseconds. Empty props mean systemd did not
    answer."""
    load, state = props.get("LoadState"), props.get("ActiveState")
    if state == "inactive" and (props.get("UnitFileState") in DISABLED or props.get("Type") == "oneshot"
                                or load == "loaded" and props.get("UnitFileState") not in ENABLED):
        # Do not let a failed endpoint probe override an intentional stop either.
        return SKIP
    if props.get("NeedDaemonReload") == "yes":
        return Fault(name, state or "unit changed", "unit or drop-in changed on disk", Action.RELOAD)
    if load in INVALID_LOAD:
        return Fault(name, load, "installed unit missing or invalid", Action.REAPPLY)
    if load != "loaded":
        return Fault(name, "unit unavailable", "systemd state unreadable or unit masked")
    if name.endswith(".timer"):
        return Fault(name, state, "timer stopped", Action.START) if state in {"failed", "inactive"} else None
    changed = number(props.get("StateChangeTimestampMonotonic"))
    timeout = start_timeout(props.get("TimeoutStartUSec"))
    stuck = props.get("Type") != "oneshot" and changed and timeout and now - changed / 1e6 >= timeout
    if (props.get("SubState") == "auto-restart" and number(props.get("NRestarts")) >= 2
            or state == "activating" and stuck):
        return Fault(name, "activation loop", "unit did not settle", Action.RESTART)
    if state in {"failed", "inactive"}:
        return Fault(name, state, "service stopped", Action.RESTART)
    return None


@dataclass(frozen=True)
class Probe:
    check: str
    ok: bool
    fault: Fault | None = None


class InputError(ValueError):
    """An installed input, or the Engineer's own settings, has the wrong shape. The message names only the field."""


def require(condition, message="Invalid installed health input"):
    if not condition:
        raise InputError(message)


def mapping(value, label="health input"):
    require(isinstance(value, dict), f"{label} must be an object")
    return value


def port(value, label="port"):
    require(type(value) is int and 1 <= value <= 65535, f"{label} must be a port number")
    return value


def absolute(value, label):
    require(isinstance(value, str) and Path(value).is_absolute() and "\0" not in value,
            f"{label} must be an absolute path")
    return value


def web_url(value):
    require(isinstance(value, str) and not any(c.isspace() for c in value))
    parts = urlsplit(value)
    require(parts.scheme in {"http", "https"} and parts.hostname and not (
        parts.username or parts.password or parts.query or parts.fragment))
    if parts.port is not None:
        port(parts.port)
    return value.rstrip("/")


def live_units(text):
    return tuple(dict.fromkeys(name for name in text.splitlines() if UNIT.fullmatch(name) and name not in SELF))


@dataclass(frozen=True)
class FleetInput:
    api: str | None
    agent_url: str | None
    enrolment: bool
    officer_id: str
    officer_account: str
    proxy_port: int


def fleet_input(text):
    data = mapping(json.loads(text))
    api = {} if data.get("api") is None else mapping(data["api"])
    rear = mapping(data["rearAdmiral"])
    officer, account = rear["id"], rear.get("account", rear["id"])
    require(isinstance(officer, str) and SLUG.fullmatch(officer)
            and isinstance(account, str) and ACCOUNT.fullmatch(account))
    enrolled = api.get("enrolment", False)
    require(type(enrolled) is bool)
    agent_url = web_url(api["agentUrl"]) if "agentUrl" in api else None
    require(not agent_url or not enrolled and urlsplit(agent_url).hostname in {"localhost", "127.0.0.1", "::1"})
    return FleetInput(web_url(api["url"]).removesuffix("/api") if api else None,
                      agent_url, enrolled, officer, account,
                      port(mapping(data.get("proxy", {})).get("port", 8317)))


def gateway_socket(text):
    data = mapping(json.loads(text))
    require(data.get("dashboard") is True and isinstance(data.get("dataDirectory"), str))
    directory = Path(data["dataDirectory"])
    require(directory.is_absolute() and "\0" not in str(directory))
    return directory / "dashboard.sock"


def proxy_credential(text):
    data = mapping(json.loads(text))
    keys = mapping(data["access"])["api-keys"]
    require(isinstance(keys, list) and keys and isinstance(keys[0], str) and re.fullmatch(r"[!-~]+", keys[0]))
    return keys[0]


def irc_reachable(config):
    try:
        with server_socket(config, timeout=5):
            return True
    except OSError:
        return False


class Probes:
    def __init__(self, run, root):
        self.run, self.root = run, root
        self.invalid = set()

    def read(self, path, parse, label, missing=None):
        result = self.root("/usr/bin/cat", path, capture=True)
        if result.returncode and missing is not None and self.root("/usr/bin/test", "-e", path).returncode == 1:
            return missing
        try:
            if result.returncode == 0:
                return parse(result.stdout)
        except (KeyError, ValueError, TypeError):
            pass
        self.invalid.add(label)
        return None

    def http(self, url, *, unix=None, header=None, privileged=False):
        args = ["/usr/bin/curl", "-q", "--proto", "=http,https", "--noproxy", "*", "--silent", "--max-time", "5",
                "--output", "/dev/null", "--write-out", "%{http_code}"]
        if unix:
            args += ["--unix-socket", str(unix)]
        if header:
            args += ["--header", "@-"]
        result = (self.root if privileged else self.run)(*args, "--", url, capture=True, input=header)
        return result.returncode == 0 and result.stdout == "200"

    def gateway(self):
        sock = self.read(ETC / "stargate.json", gateway_socket, "stargate.json")
        # The socket is inside the gateway account's private directory.
        ok = sock is not None and self.http("http://stargate/api/fleet", unix=sock, privileged=True)
        fault = Fault(GATEWAY, "dashboard not responding", "gateway endpoint unavailable", Action.RESTART) if not ok else None
        return Probe(GATEWAY_CHECK, ok, fault)

    def proxy(self, installed):
        key = self.read(ETC / "proxy.json", proxy_credential, "proxy.json")
        # The firewall allows the proxy port to officers and the gateway, not the Engineer (pre-D2b).
        ok = bool(installed and key and self.http(f"http://127.0.0.1:{installed.proxy_port}/v1/models",
                                                  header=f"Authorization: Bearer {key}\n", privileged=True))
        fault = Fault(PROXY, "model catalogue not responding", "proxy endpoint unavailable", Action.RESTART) if not ok else None
        return Probe(PROXY_CHECK, ok, fault if installed else None)

    def officer(self, installed) -> Probe | None:
        if installed.enrolment:
            # The signing proxy socket is bound to the officer's UID and is not shared with the Engineer.
            result = self.root("/usr/sbin/runuser", "-u", "ss-" + installed.officer_id, "--",
                               APP / "bin/subspace-request", "/api/v1/me")
            ok = result.returncode == 0
        elif installed.agent_url:
            ok = self.http(installed.agent_url + "/api/v1/me", header=f"X-Subspace-Agent: {installed.officer_account}\n")
        else:
            return None
        return Probe(OFFICER_CHECK, ok)
