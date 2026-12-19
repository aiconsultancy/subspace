"""Read the installed fleet's health inputs and probe its service endpoints."""

from dataclasses import dataclass
import json
from pathlib import Path
import re
import socket
import ssl
from urllib.parse import urlsplit


ETC = Path("/etc/subspace-fleet")
APP = Path("/opt/subspace-fleet")
GATEWAY = "subspace-fleet-gateway.service"
PROXY = "subspace-fleet-proxy.service"
REAPPLY = "subspace-fleet-engineer-reapply.service"
SELF = {"subspace-fleet-engineer.service", REAPPLY}
UNIT = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,155}\.(?:service|timer)")
SLUG = re.compile(r"[a-z0-9][a-z0-9-]{0,34}")
ACCOUNT = re.compile(r"[a-zA-Z][a-zA-Z0-9_-]{0,31}")


@dataclass(frozen=True)
class Fault:
    key: str
    observed: str
    cause: str
    action: str = "observe"


@dataclass(frozen=True)
class Probe:
    check: str
    ok: bool
    fault: Fault | None = None


def require(condition):
    if not condition:
        raise ValueError("Invalid installed health input")


def mapping(value):
    require(isinstance(value, dict))
    return value


def port(value):
    require(type(value) is int and 1 <= value <= 65535)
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


def gateway_list(text):
    rows = json.loads(text)
    require(isinstance(rows, list))
    names = set()
    for row in rows:
        require(isinstance(row, list) and len(row) == 2 and all(isinstance(item, str) for item in row))
        user, file = row
        path = Path(file)
        require(user.startswith("ss-") and path.parent == ETC and path.suffix == ".json"
                and re.fullmatch(r"gateway(?:-agent-[a-z0-9-]+)?", path.stem))
        names.add(f"subspace-fleet-{path.stem}.service")
    return names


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
        with socket.create_connection((config["host"], config["port"]), timeout=5) as sock:
            if config["tls"]:
                context = ssl.create_default_context()
                if "caFile" in config:
                    context.load_verify_locations(cafile=config["caFile"])
                with context.wrap_socket(sock, server_hostname=config["host"]):
                    pass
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
        fault = Fault(GATEWAY, "dashboard not responding", "gateway endpoint unavailable", "restart") if not ok else None
        return Probe("gateway endpoint", ok, fault)

    def proxy(self, installed):
        key = self.read(ETC / "proxy.json", proxy_credential, "proxy.json")
        # The firewall allows the proxy port to officers and the gateway, not the Engineer (pre-D2b).
        ok = bool(installed and key and self.http(f"http://127.0.0.1:{installed.proxy_port}/v1/models",
                                                  header=f"Authorization: Bearer {key}\n", privileged=True))
        fault = Fault(PROXY, "model catalogue not responding", "proxy endpoint unavailable", "restart") if not ok else None
        return Probe("model proxy", ok, fault if installed else None)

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
        return Probe("officer request", ok)
