"""Read the installed fleet's health inputs and probe its service endpoints: classify, the input parsers and
Probes. The types and names they share with the rest of the Engineer are in engineer_model.py."""

from dataclasses import dataclass
import json
from pathlib import Path
import re
import subprocess
from urllib.parse import urlsplit

from engineer_model import (APP, ETC, GATEWAY, GATEWAY_CHECK, OFFICER_CHECK, PROXY, PROXY_CHECK, SELF, Action,
                            Fault)
from fleet_validate import UNIT, account, member_id, port, require
from irc_client import server_socket


INVALID_LOAD = {"not-found", "bad-setting", "error"}
ENABLED = {"enabled", "enabled-runtime"}
DISABLED = {"disabled", "masked", "masked-runtime"}
ACTIVE_UNIT_STATES = {"active", "activating", "deactivating", "reloading"}
SYSTEMCTL = "/usr/bin/systemctl"


def command(*args, timeout=8, capture=False, input=None):
    try:
        return subprocess.run(args, timeout=timeout, check=False, input=input, text=True,
                              stdin=subprocess.DEVNULL if input is None else None,
                              stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                              stderr=subprocess.PIPE if capture else subprocess.DEVNULL, errors="replace")
    except (OSError, subprocess.TimeoutExpired):
        return subprocess.CompletedProcess(args, 125, "")


def unit_state(unit, run=command):
    """The active state systemd reports, or None when the unprivileged query fails."""
    result = run(SYSTEMCTL, "show", "--property=ActiveState", "--value", unit, capture=True)
    return (result.stdout or "").strip() if result.returncode == 0 else None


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


def mapping(value, label="health input"):
    require(isinstance(value, dict), f"{label} must be an object")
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
    officer = member_id(rear["id"], "rearAdmiral.id")
    officer_account = account(rear.get("account", officer), "rearAdmiral.account")
    enrolled = api.get("enrolment", False)
    require(type(enrolled) is bool)
    agent_url = web_url(api["agentUrl"]) if "agentUrl" in api else None
    require(not agent_url or not enrolled and urlsplit(agent_url).hostname in {"localhost", "127.0.0.1", "::1"})
    return FleetInput(web_url(api["url"]).removesuffix("/api") if api else None,
                      agent_url, enrolled, officer, officer_account,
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
