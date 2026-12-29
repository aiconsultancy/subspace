"""Read the installed fleet's health inputs and probe its service endpoints: classify, the input parsers and
Probes. The types and names they share with the rest of the Engineer are in engineer_model.py."""

from dataclasses import dataclass, replace
import json
import math
from pathlib import Path
import re
from urllib.parse import urlsplit

from engineer_model import (MODEL_WORKER, APP, ETC, GATEWAY, GATEWAY_CHECK, OFFICER_CHECK, PROXY, PROXY_CHECK, SELF, Action,
                            Fault, Transition, UnitAssessment, number, runs)
from fleet_sections import RESUME_UNIT, UNITS
from fleet_validate import PROBE_TIMEOUT, PROXY_PORT, UNIT, Invalid, argument, fleet_member_id, irc_account_name, mapping, port, require
from irc_client import server_socket
from systemd_show import main_exit, queued_job


INVALID_LOAD = {"not-found", "bad-setting", "error"}
ENABLED = {"enabled", "enabled-runtime"}
DISABLED = {"disabled", "masked", "masked-runtime"}
STARTING_STATES = {"activating", "reloading"}
STOPPING_STATES = {"deactivating"}


SKIP = UnitAssessment(skipped=True)
STARTING = UnitAssessment(transition=Transition.STARTING)
STOPPING = UnitAssessment(transition=Transition.STOPPING)
# Any other job type, or none read, leaves the direction unknown (QUEUED).
JOB_DIRECTIONS = {"start": Transition.STARTING, "restart": Transition.STARTING, "stop": Transition.STOPPING}
INVENTORY_UNIT = re.compile(r"(?:[A-Za-z0-9:_.@-]|\\x[0-9A-Fa-f]{2})+\."
                            r"(?:service|timer|socket|target|path|mount|automount|device|scope|slice|swap)")


def input_text(contents):
    try:
        return contents.decode("utf-8")
    except UnicodeDecodeError:
        raise Invalid("Installed health input is not UTF-8.") from None


def start_timeout(value):
    # systemctl formats timespans such as "1min 30s"; zero and infinity disable the deadline.
    seconds = {"w": 604800, "d": 86400, "h": 3600, "min": 60, "s": 1, "ms": .001, "us": .000001}
    tokens = re.findall(r"([0-9]{1,12})(w|d|h|min|s|ms|us)(?: |$)", value or "")
    if " ".join(amount + unit for amount, unit in tokens) != value:
        return (number(value) or 0) / 1e6
    return sum(int(amount) * seconds[unit] for amount, unit in tokens)


def start_expired(props, now):
    """Compare a finite systemd timeout to the observed transition, on systemd's monotonic clock: now is when the
    sample was taken, and classify alone asks."""
    changed = number(props.get("StateChangeTimestampMonotonic"))
    timeout = start_timeout(props.get("TimeoutStartUSec"))
    return bool(changed and timeout and now is not None and now - changed / 1e6 >= timeout)


def timer_jobs(units):
    """The services the installed timers among units start, by systemd's default name for a timer's job."""
    return {unit.removesuffix(".timer") + ".service" for unit in units if unit.endswith(".timer")}


def is_timer_job(props, timer_job):
    """Whether a unit is a timer's job: an installed timer starts it, or systemd says a timer triggered it."""
    return timer_job or props.get("Type") == "oneshot" and any(
        unit.endswith(".timer") for unit in props.get("TriggeredBy", "").split())


def completed_run(props):
    """Whether a timer job's last run is seen to have completed, failed or succeeded: never one in progress
    (activating) or whose outcome is unknown, which leaves its runs' episode as it was."""
    state = props.get("ActiveState")
    success = (state in {"active", "inactive"} and props.get("Result") == "success"
               and bool(number(props.get("ExecMainExitTimestampMonotonic")))
               and main_exit(props) == 0)
    return props.get("LoadState") == "loaded" and (state == "failed" or success)


def stopped_on_purpose(props):
    loaded = props.get("LoadState") == "loaded"
    file_state = props.get("UnitFileState")
    return (props.get("ActiveState") == "inactive"
            and (file_state in DISABLED or loaded and (props.get("Type") == "oneshot" or file_state not in ENABLED)))


def unit_transition(state, props, job_type):
    """A job's direction takes precedence over raw unit state, even when the unit still looks active. When list-jobs
    gives none (it timed out, or matched no job), show's explicit transition stands: activating (or reloading) is
    starting, deactivating stopping. A queued job of unknown direction (QUEUED) is left only when neither says."""
    loaded = props.get("LoadState") == "loaded"
    explicit = (None if not loaded else Transition.STOPPING if state in STOPPING_STATES else
                Transition.STARTING if state in STARTING_STATES else None)
    if queued_job(props):
        return JOB_DIRECTIONS.get(job_type) or explicit or Transition.QUEUED
    return explicit


def classify(name, props, now, job, job_type=None) -> UnitAssessment:
    """The unit's health and transition from one systemd sample. `now` is monotonic seconds, `job` means timer job,
    and `job_type` is from list-jobs if the queued ID could be matched."""
    load, state = props.get("LoadState"), props.get("ActiveState")
    if name == MODEL_WORKER:
        return UnitAssessment(fault=None if state == "active" else
                              Fault(name, "not active", "observed service is not running", Action.WATCH))
    oneshot = props.get("Type") == "oneshot"
    loaded = load == "loaded"
    if loaded and job:
        # A timer's job is not a daemon: loaded and valid, its definition is healthy whether it waits for its timer,
        # runs or has finished. Its failed runs are their own target (runs()), watched and never repaired, as a
        # restart would only run it once more and its timer runs it again. A stale definition is left to a reload for
        # another unit or the next install; a missing or invalid one takes the definition ladder below, as any
        # unit's does.
        failed = Fault(runs(name), state, "timer job failed; its timer runs it again", Action.WATCH)
        return UnitAssessment(fault=failed if state == "failed" else None)
    transition = unit_transition(state, props, job_type)
    # systemd's start deadline runs only once activation starts, not while a job waits on a dependency.
    activating = loaded and transition is Transition.STARTING and state in STARTING_STATES
    overdue = activating and start_expired(props, now)
    assessment = UnitAssessment(transition=transition, overdue=overdue)
    if loaded and transition is not None and not activating:
        return assessment
    if transition is None and stopped_on_purpose(props):
        # Do not let a failed endpoint probe override an intentional stop either.
        return SKIP
    stuck = overdue and not oneshot
    looping = props.get("SubState") == "auto-restart" and (number(props.get("NRestarts")) or 0) >= 2
    if activating and not (stuck or looping):
        # A oneshot has no activation loop to restart: past its own deadline, it is an overdue start, which
        # verification fails (engineer_model.verification_scan).
        return assessment
    if props.get("NeedDaemonReload") == "yes":
        return replace(assessment, fault=Fault(name, state or "unit changed", "unit or drop-in changed on disk", Action.RELOAD))
    if load in INVALID_LOAD:
        return replace(assessment, fault=Fault(name, load, "installed unit missing or invalid", Action.REAPPLY))
    if not loaded or not state:
        return replace(assessment, fault=Fault(name, "unit unavailable", "systemd state unreadable or unit masked"),
                       unread=not load or (loaded and not state))
    if looping or stuck:
        action = Action.START if name.endswith(".timer") else Action.RESTART
        return replace(assessment, fault=Fault(name, "activation loop", "unit did not settle", action))
    if state in {"failed", "inactive"}:
        return UnitAssessment(Fault(name, state, "timer stopped", Action.START) if name.endswith(".timer")
                              else Fault(name, state, "service stopped", Action.RESTART))
    return UnitAssessment()


@dataclass(frozen=True)
class Probe:
    check: str
    ok: bool | None  # None when the check could not be made: no endpoint identified, or its wrapper failed.
    fault: Fault | None = None
    why: str | None = None  # Why it could not be made, where status should say.


# A request that ran: curl's %{http_code}, which it writes whether or not the request succeeded ("000" if it never
# reached the endpoint); without one, curl itself never ran, as when sudo refused or could not start it.
HTTP_CODE = re.compile(r"[0-9]{3}")
# The officer probe's wrapper prints this before it execs subspace-request, so a request that ran is told apart from a
# runuser or sudo that never started it; a shell that cannot exec it then exits 126 or 127. The request's own output
# goes to /dev/null: only its exit status is read (OFFICER_WRAPPER).
PROBE_STARTED = "subspace-engineer-probe-started"
OFFICER_WRAPPER = f'printf "%s\\n" {PROBE_STARTED}; exec "$0" "$@" >/dev/null 2>&1'
EXEC_FAILED = {126, 127}
PROBE_NOT_STARTED, WRAPPER_FAILED = "the probe could not be started", "the probe's wrapper could not run its request"


def officer_applies(installed):
    """Whether this fleet has an officer request check: an enrolled fleet's officers request through its gateway, so
    the gateway is restored only once that check passes; an agent listener's check is its own, reported apart from
    the gateway (Fleet.scan)."""
    return bool(installed.api and (installed.enrolment or installed.agent_url))


def web_url(value):
    require(not any(c.isspace() for c in argument(value)))
    try:
        parts = urlsplit(value)
        hostname, service_port = parts.hostname, parts.port
    except ValueError:
        raise Invalid("Invalid API URL.") from None
    require(parts.scheme in {"http", "https"} and hostname and not (
        parts.username or parts.password or parts.query or parts.fragment))
    if service_port is not None:
        port(service_port, "URL port")
    return value.rstrip("/")


def health_input(value):
    """An installed input's JSON object, whose problems are reported as the health input's, without detail."""
    return mapping(value, "health input")


def json_object(text):
    """Decode an installed JSON object without reporting its private contents."""
    def reject_constant(_):
        raise ValueError

    def finite_float(value):
        parsed = float(value)
        if not math.isfinite(parsed):
            raise ValueError
        return parsed

    try:
        return health_input(json.loads(text, parse_constant=reject_constant, parse_float=finite_float))
    except (ValueError, RecursionError):
        raise Invalid("Invalid installed health input.") from None


def live_units(text):
    """Every unit the installed inventory lists, each a valid entry, templates included."""
    rows = text.removesuffix("\n").split("\n") if text not in ("", "\n") else []
    require(all(len(name) <= 255 and not name.startswith("@") and name.count("@") <= 1
                and INVENTORY_UNIT.fullmatch(name) for name in rows),
            "Invalid installed unit inventory.")
    return tuple(dict.fromkeys(rows))


def targets(units):
    """The runnable units among units the Engineer supports and may repair: never a bare template (name@.service),
    which only its instances run, nor its own units (SELF), nor RESUME_UNIT, which waits for the installer locks that
    a repair holds. The live and startup inventories both go through it."""
    return tuple(unit for unit in units if isinstance(unit, str) and UNIT.fullmatch(unit)
                 and unit not in SELF | {RESUME_UNIT} and not unit.rsplit(".", 1)[0].endswith("@"))


@dataclass(frozen=True)
class FleetInput:
    api: str | None
    agent_url: str | None
    enrolment: bool
    officer_id: str
    officer_account: str
    proxy_port: int


def fleet_input(text):
    data = json_object(text)
    api = {} if data.get("api") is None else health_input(data["api"])
    rear = health_input(data.get("rearAdmiral"))
    officer = fleet_member_id(rear.get("id"), "rearAdmiral.id")
    officer_account = irc_account_name(rear.get("account", officer), "rearAdmiral.account")
    enrolled = api.get("enrolment", False)
    require(type(enrolled) is bool)
    agent_url = web_url(api["agentUrl"]) if "agentUrl" in api else None
    require(not agent_url or not enrolled and urlsplit(agent_url).hostname in {"localhost", "127.0.0.1", "::1"})
    return FleetInput(web_url(api.get("url")).removesuffix("/api") if api else None,
                      agent_url, enrolled, officer, officer_account,
                      port(health_input(data.get("proxy", {})).get("port", PROXY_PORT), "proxy.port"))


def gateway_socket(text):
    data = json_object(text)
    require(data.get("dashboard") is True)
    directory = Path(argument(data.get("dataDirectory")))
    require(directory.is_absolute())
    return directory / "dashboard.sock"


def proxy_credential(text):
    data = json_object(text)
    keys = health_input(data.get("access")).get("api-keys")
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

    def inventory(self, startup):
        """(the units to probe, the units listed): the live inventory's runnable targets and every unit it lists.
        Without the file, the startup snapshot's units still name what to probe, but no removal is proven (listed
        None); unreadable or invalid, no unit is observed, rather than none installed."""
        path = UNITS
        result = self.root("/usr/bin/cat", path, capture=True, text=False)
        if result.returncode and self.root("/usr/bin/test", "-e", path).returncode == 1:
            return tuple(startup), None
        listed = self.parsed(result, live_units, "units")
        return ((), None) if listed is None else (targets(listed), frozenset(listed))

    def read(self, path, parse, label):
        return self.parsed(self.root("/usr/bin/cat", path, capture=True, text=False), parse, label)

    def parsed(self, result, parse, label):
        """parse's value of a cat's result, or None, with label recorded as invalid."""
        try:
            if result.returncode == 0:
                return parse(input_text(result.stdout))
        except Invalid:
            pass
        self.invalid.add(label)
        return None

    def http(self, url, *, unix=None, header=None, privileged=False, officer_id=None):
        args = ["/usr/bin/curl", "-q", "--proto", "=http,https", "--noproxy", "*", "--silent", "--max-time", str(PROBE_TIMEOUT),
                "--output", "/dev/null", "--write-out", "%{http_code}"]
        if unix:
            args += ["--unix-socket", str(unix)]
        if header:
            args += ["--header", "@-"]
        if officer_id is not None:
            args = ["/usr/sbin/runuser", "-u", "ss-" + officer_id, "--", *args]
            privileged = True
        result = (self.root if privileged else self.run)(*args, "--", url, capture=True, input=header)
        return http_answer(result)

    def gateway(self):
        sock = self.read(ETC / "stargate.json", gateway_socket, "stargate.json")
        # The socket is inside the gateway account's private directory.
        ok, why = self.http("http://stargate/api/fleet", unix=sock, privileged=True) if sock is not None else (None, None)
        fault = (Fault(GATEWAY, "dashboard not responding", "gateway endpoint unavailable", Action.RESTART)
                 if ok is False else None)
        return Probe(GATEWAY_CHECK, ok, fault, why)

    def proxy(self, installed):
        if installed is None:
            return Probe(PROXY_CHECK, None)
        key = self.read(ETC / "proxy.json", proxy_credential, "proxy.json")
        # The firewall allows the proxy port to officers and the gateway, not the Engineer (pre-D2b).
        ok, why = (self.http(f"http://127.0.0.1:{installed.proxy_port}/v1/models",
                             header=f"Authorization: Bearer {key}\n", privileged=True) if key is not None else (None, None))
        fault = (Fault(PROXY, "model catalogue not responding", "proxy endpoint unavailable", Action.RESTART)
                 if ok is False else None)
        return Probe(PROXY_CHECK, ok, fault, why)

    def officer(self, installed) -> Probe:
        """The officer request probe, where officer_applies."""
        if installed.enrolment:
            # The signing proxy socket is bound to the officer's UID and is not shared with the Engineer.
            result = self.root("/usr/sbin/runuser", "-u", "ss-" + installed.officer_id, "--", "/bin/sh", "-c",
                               OFFICER_WRAPPER, APP / "bin/subspace-request", "/api/v1/me", capture=True)
            ok, why = officer_answer(result)
        else:
            ok, why = self.http(installed.agent_url + "/api/v1/me",
                                officer_id=installed.officer_id, header=f"X-Subspace-Agent: {installed.officer_account}\n")
        return Probe(OFFICER_CHECK, ok, None, why)


def http_answer(result):
    """(ok, why) of a curl probe's CommandResult: a request that ran passed only with status 200 (ok False for any
    other, or none reached); one that never ran is unavailable (ok None), with why."""
    if not result.started:
        return None, PROBE_NOT_STARTED
    code = result.stdout.strip() if isinstance(result.stdout, str) else ""
    if not HTTP_CODE.fullmatch(code):
        return None, WRAPPER_FAILED
    return result.returncode == 0 and code == "200", None


def officer_answer(result):
    """(ok, why) of the officer probe's CommandResult: unavailable unless its wrapper emitted PROBE_STARTED and could exec
    subspace-request; otherwise subspace-request's own exit says whether the request passed."""
    if not result.started:
        return None, PROBE_NOT_STARTED
    first = (result.stdout or "").split("\n", 1)[0] if isinstance(result.stdout, str) else ""
    if first != PROBE_STARTED or result.returncode in EXEC_FAILED:
        return None, WRAPPER_FAILED
    return result.returncode == 0, None
