# /// script
# requires-python = ">=3.9"
# dependencies = []
# ///
"""Screenshot evidence from the debug capture build, isolated from the real user.

Usage: scripts/capture.sh <out-dir> [steps]; scripts/capture.sh --help lists
the CAPTURE_* options.

steps is SUBSPACE_CAPTURE_STEPS (see AGENTS.md), default
"wait:5000;shot:main". Use link:<space-id>,<url> for an internal Space
route, after a wait: if its fixture data must load first. The app parses and
runs the steps itself (subspace-framework/host/app/src/capture.rs).

The app starts in the background from an empty environment and sees only
fixtures: a new HOME and XDG folders, a gh config with the fictional octo-dev
accounts and a gh that hands out fixture tokens, the fictional GitHub and
Subspace API servers on loopback (so no real API or credentials; the GitHub
one also answers Sign in with GitHub, whose debug-build tokens stay in a file
in the fixture home), no token variables and no login-shell PATH. Never launch
a capture any other way: `open` passes the caller's environment to the app,
and XDG_CONFIG_HOME alone exposes the real gh accounts.

Linux uses the native executable, a private Xvfb display and a private D-Bus
session, including on Wayland desktops. A Vulkan driver is required; Mesa
lavapipe supports headless machines without a GPU. A web Space's page shows
as a snapshot drawn over its native view, and click: and move: steps on it
reach the page (spaces/web/src/mirror.rs).

Standard library only, so the script fixtures can import it with
`python3 -I`; scripts/capture.sh runs it with `uv run --script`.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import textwrap
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Mapping, Optional, Sequence

DEFAULT_STEPS = "wait:5000;shot:main"
USAGE = "usage: scripts/capture.sh <out-dir> [steps]"
# The PATH the app gets after the fixture's own bin folder.
SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin"
# The private display's only screen.
XVFB_SCREEN = "-screen 0 1600x1000x24 -nolisten tcp"
# Where the Vulkan loader finds system drivers.
VULKAN_ICD_DIRS = ("/usr/share/vulkan/icd.d", "/etc/vulkan/icd.d", "/usr/local/share/vulkan/icd.d")
# nsh refuses a package header over 16 MiB.
TSX_HEADER_LIMIT = 16 << 20
TSX_APP_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")
SERVER_ADDRESS = re.compile(r"http://127\.0\.0\.1:[0-9]*")


class CaptureError(Exception):
    """A refusal or failure: the message goes to standard error and the script exits with `status`."""

    def __init__(self, message: str, status: int = 1):
        super().__init__(message)
        self.status = status


# --- Options -----------------------------------------------------------------


@dataclass(frozen=True)
class Option:
    """One CAPTURE_* variable. Unset and empty mean the same. `choices` are
    the values it takes; capture refuses any other only when `checked` is
    set, because the fixture servers check the rest themselves."""

    name: str
    value: str
    help: str
    choices: tuple = ()
    checked: bool = False
    default: str = ""


OPTIONS = (
    Option("CAPTURE_THEME", "<name>", "saved appearance.theme (default: none saved, which shows Cupertino Dark)"),
    Option("CAPTURE_FIRST_RUN", "1", "no state.json or config.json, as at a new install's first start; it refuses "
           "CAPTURE_THEME, CAPTURE_STATE, CAPTURE_CONFIG, CAPTURE_IRC_CONFIG and CAPTURE_FLEET_API"),
    Option("CAPTURE_STATE", "'{...}'", "keys merged into state.json"),
    Option("CAPTURE_CONFIG", "'{...}'", "keys merged into config.json, such as boards (Linux rejects a "
           "webBoards.fleet-console entry)"),
    Option("CAPTURE_STARTUP_FAILURE", "<1|system|headscale-error>", "capture the missing Headscale profile for "
           "device pairing; system for a missing sign-in invite, headscale-error for unreadable embedded "
           "network settings"),
    Option("CAPTURE_RUNS_DELAY", "<secs>", "hold each Actions run list"),
    Option("CAPTURE_ITEM_DELAY", "<secs>", "hold each GitHub issue or pull request detail read"),
    Option("CAPTURE_IRC_CONFIG", "<file>", "IRC board config; use scripts/irc-test-server.sh"),
    Option("CAPTURE_TSX_PACKAGE", "<file>", "a TSX Spaces package, such as mise run tsx-package's output, kept "
           "under its app ID as the Space keeps an install"),
    Option("CAPTURE_TSX_KEY", "<key id>", "with CAPTURE_TSX_PACKAGE, its release key ID: the install is then "
           "recorded as `capture`, so CAPTURE_CONFIG can grant its capabilities"),
    Option("CAPTURE_NO_GH", "1", "no gh accounts, as for a user without the GitHub CLI"),
    Option("CAPTURE_NO_API", "1", "no Subspace API variables for the app, for a build with no API backend "
           "(SUBSPACE_BUILD_CONFIG naming {\"api_backend\": \"none\"}), which refuses to start with them"),
    Option("CAPTURE_NO_UPDATES_STREAM", "1", "the Subspace API fixture has no live updates stream"),
    Option("CAPTURE_NO_EVIDENCE", "1", "the Subspace API fixture has no issue evidence routes"),
    Option("CAPTURE_RELATIONS_UNAVAILABLE", "1", "the Subspace API fixture omits embedded relations and refuses "
           "the separate read; the fixture reads this variable itself"),
    Option("CAPTURE_DECISION_SCENARIO", "<scenario>", "the Decisions fixture",
           ("normal", "missing", "forbidden", "unavailable", "conflict", "paging", "choices", "choices-expired",
            "answer-notes", "design-approval", "document-approval", "named-approval-group")),
    Option("CAPTURE_IRC_CREDENTIAL", "1", "the Subspace API fixture issues fictional IRC sign-ins, so Channels "
           "keeps a network for each server the fixture's fleets use"),
    Option("CAPTURE_MANAGED_IRC", "<1|credential-error>", "start loopback Ergo with the real IRC auth hook and "
           "one initiative; credential-error shows the failed credential read", ("1", "credential-error")),
    Option("CAPTURE_INITIATIVE_SETTINGS", "1", "let the fictional administrator edit initiative settings"),
    Option("CAPTURE_HEADSCALE_SETTINGS", "1", "show the Headscale settings with paired fixture devices"),
    Option("CAPTURE_PHONE_PAIRING", "<state>", "the Headscale settings, with Pair a phone or tablet in that state",
           ("creating", "showing", "expired", "unconfirmed", "paired", "failed", "signin-only")),
    Option("CAPTURE_FLEET_CHECKOUT", "1", "enable the repository checkout settings for the fixture admin"),
    Option("CAPTURE_NO_MEMBERSHIPS", "1", "the Subspace API fixture's person belongs to no initiative"),
    Option("CAPTURE_DIRECT_PROJECT_ROLE", "<role>", "the fixture person also holds this direct role on its "
           "project, for a project member's view", ("viewer", "contributor")),
    Option("CAPTURE_API_UNREACHABLE", "1", "the app's Subspace API address is a loopback port nothing listens "
           "on, so every read finds the API unreachable"),
    Option("CAPTURE_INITIATIVES_DELAY", "<secs>", "the Subspace API fixture holds each memberships read"),
    Option("CAPTURE_CHANGE_AFTER", "<secs>", "the fixture retitles SUB-1 after <secs> seconds, as a change "
           "elsewhere"),
    Option("CAPTURE_FLEET", "1", "the fixture adds the neutral FLT project and the demo world's NAV, MAP, WARP "
           "and RELAY issues for web Space evidence"),
    Option("CAPTURE_FLEET_SITES", "<file>", "copy a fictional fleet-sites.json beside the fixture connection "
           "file"),
    Option("CAPTURE_SHARED_FLEETS", "1", "give the fleet fixture initiative a second assigned fleet"),
    Option("CAPTURE_SECONDARY_FLEET_IRC_PORT", "<port>", "put the fixture's second fleet on another loopback "
           "server"),
    Option("CAPTURE_MEMBER_MANAGEMENT", "1", "show Projects membership controls with fictional people"),
    Option("CAPTURE_FLEET_API", "1", "a fictional Stargate Fleet API (the aurora fleet) on loopback; saves the "
           "Settings > Fleets token and configures the built-in Fleet Console on macOS. With CAPTURE_FLEET=1 "
           "the API's aurora fleet records the address as its fleetApiUrl, so the app uses it"),
    Option("CAPTURE_FLEET_REFUSE_DIFF_PAGES", "1", "still fleet with busy file continuations (Retry-After: 30); "
           "requires CAPTURE_FLEET_API=1"),
    Option("CAPTURE_FLEET_TICK", "<secs>", "seconds between fictional crew changes (0 holds the fixture still)"),
    Option("CAPTURE_FLEET_STALE", "1", "serve a retained fleet overview to exercise Starbase refresh"),
    Option("CAPTURE_CREW_DETAIL_MODE", "<mode>", "the Fleet crew fixture mode",
           ("full", "old-200", "not-found", "over-cap", "checkout-update")),
    Option("CAPTURE_FLEET_IRC_PORT", "<port>", "with CAPTURE_FLEET=1, advertise the loopback Ergo fixture"),
    Option("CAPTURE_FLEET_TOKEN", "<saved|none|moved>", "with CAPTURE_FLEET_API=1, the aurora fleet's Settings > "
           "Fleets token: saved for the fixture's address (the default), none saved, or fixture-fleet-moved "
           "saved for https://aurora-old.example.test, so the fleet shows Address changed; the fixture's log "
           "(CAPTURE_KEEP_LOG=1) fingerprints each request's token",
           ("saved", "none", "moved"), checked=True, default="saved"),
    Option("CAPTURE_MOVE_UNCONFIRMED", "1", "a committed move lists its sub-issues as not confirmed, as a NETT "
           "move can"),
    Option("CAPTURE_UPLOAD_SCENARIO", "<unknown|absent>", "the first issue opened shows an upload NETT left "
           "unresolved", ("unknown", "absent"), checked=True),
    Option("CAPTURE_AGENTSVIEW_CONFIG", "<file>", "copy synthetic AgentsView settings into the capture home"),
    Option("CAPTURE_KEEP_LOG", "1", "copy the app's logs into <out-dir>"),
    Option("CAPTURE_FEATURES", "<list>", "comma-separated Cargo features added to the build, such as "
           "space-lab,component-gallery; built in, they start off until CAPTURE_CONFIG turns them on"),
)
OPTIONS_BY_NAME = {option.name: option for option in OPTIONS}
# What CAPTURE_FIRST_RUN cannot take, because each writes a state or config file.
FIRST_RUN_CONFLICTS = ("CAPTURE_THEME", "CAPTURE_STATE", "CAPTURE_CONFIG", "CAPTURE_IRC_CONFIG", "CAPTURE_FLEET_API")


def help_text() -> str:
    lines = [USAGE, "", "Optional variables (unset and empty are the same):"]
    for option in OPTIONS:
        lines.append(f"  {option.name}={option.value}")
        lines += textwrap.wrap(option.help, 78, initial_indent="      ", subsequent_indent="      ")
        if option.choices and "|" not in option.value:
            lines.append(f"      one of: {', '.join(option.choices)}")
    return "\n".join(lines) + "\n"


class Settings:
    """The CAPTURE_* variables of one run."""

    def __init__(self, env: Mapping[str, str]):
        self._env = env

    def get(self, name: str) -> str:
        return self._env.get(name, "") or OPTIONS_BY_NAME[name].default

    def on(self, name: str) -> bool:
        return bool(self.get(name))


def spoken_list(items: Sequence[str]) -> str:
    return items[0] if len(items) == 1 else f"{', '.join(items[:-1])} or {items[-1]}"


def validate(settings: Settings) -> None:
    """The option rules. Each refusal exits with status 2."""
    for option in OPTIONS:
        if option.checked and settings.get(option.name) not in ("", *option.choices):
            raise CaptureError(f"{option.name} must be {spoken_list(option.choices)}", 2)
    if settings.on("CAPTURE_FIRST_RUN"):
        for name in FIRST_RUN_CONFLICTS:
            if settings.on(name):
                raise CaptureError(
                    f"CAPTURE_FIRST_RUN starts with no state or config file, so it cannot take {name}", 2)
    if settings.on("CAPTURE_FLEET_REFUSE_DIFF_PAGES") and not settings.on("CAPTURE_FLEET_API"):
        raise CaptureError("CAPTURE_FLEET_REFUSE_DIFF_PAGES requires CAPTURE_FLEET_API=1.", 2)


# --- Prerequisites -----------------------------------------------------------


@dataclass(frozen=True)
class Prerequisite:
    """A tool capture needs and its package for each package manager."""

    tool: str
    packages: Mapping[str, str]


# Keep in step with SUB-146's doctor preflight. uv is checked by capture.sh.
LINUX_PREREQUISITES = (
    Prerequisite("dbus-run-session", {"apt-get": "dbus-daemon", "dnf": "dbus-daemon"}),
    Prerequisite("dbus-daemon", {"apt-get": "dbus-daemon", "dnf": "dbus-daemon"}),
    Prerequisite("xvfb-run", {"apt-get": "xvfb", "dnf": "xorg-x11-server-Xvfb"}),
    Prerequisite("Xvfb", {"apt-get": "xvfb", "dnf": "xorg-x11-server-Xvfb"}),
    Prerequisite("xauth", {"apt-get": "xauth", "dnf": "xorg-x11-xauth"}),
)
VULKAN_DRIVER = Prerequisite("a Vulkan driver", {"apt-get": "mesa-vulkan-drivers", "dnf": "mesa-vulkan-drivers"})


def package_manager(os_release: str) -> str:
    """dnf on Fedora and RHEL; apt-get on Debian, Ubuntu and anything else."""
    names = []
    for line in os_release.splitlines():
        key, _, value = line.partition("=")
        if key in ("ID", "ID_LIKE"):
            names += value.strip().strip('"').split()
    return "dnf" if any(name in ("fedora", "rhel", "centos") for name in names) else "apt-get"


def install_command(manager: str, prerequisite: Prerequisite) -> str:
    return f"sudo {manager} install {prerequisite.packages[manager]}"


def read_os_release() -> str:
    try:
        return Path("/etc/os-release").read_text()
    except OSError:
        return ""


def has_vulkan_driver(dirs: Sequence[str] = VULKAN_ICD_DIRS) -> bool:
    return any(name.endswith(".json") for directory in dirs if os.path.isdir(directory)
               for name in os.listdir(directory))


# --- Fixture files -----------------------------------------------------------


def tsx_app_id(package: Path) -> str:
    """The app ID from an nsh package's header alone.

    A package starts with NSHP, a format and flags, then the JSON header's
    length as a little-endian u32 and the header itself. The store keeps
    each app as <app id>.nshpkg and refuses any other name. The app verifies
    the package, so a wrong ID is refused, not trusted."""
    with open(package, "rb") as file:
        prefix = file.read(12)
        if len(prefix) < 12:
            raise CaptureError(f"capture: {package} is truncated: no package prefix")
        if prefix[:4] != b"NSHP":
            raise CaptureError(f"capture: {package} is not an nsh package")
        header_len = int.from_bytes(prefix[8:12], "little")
        if header_len > TSX_HEADER_LIMIT:
            raise CaptureError(f"capture: {package} has an oversized header ({header_len} bytes; nsh allows 16 MiB)")
        if 12 + header_len > os.fstat(file.fileno()).st_size:
            raise CaptureError(f"capture: {package} is truncated: its header runs past the end")
        header = file.read(header_len)
    try:
        app = json.loads(header).get("app")
        app_id = app.get("id") if isinstance(app, dict) else None
    except (ValueError, AttributeError):
        app_id = None
    if not isinstance(app_id, str) or not TSX_APP_ID.fullmatch(app_id):
        raise CaptureError(f"capture: {package} names no valid app ID")
    return app_id


def settings_files(settings: Settings, fleet_api: str, platform: str) -> dict:
    """state.json, config.json and the fleet token file, by name."""
    theme = settings.get("CAPTURE_THEME")
    state = {"appearance.theme": theme} if theme else {}
    state.update(json.loads(settings.get("CAPTURE_STATE") or "{}"))
    config = {"repos": ["acme/web", "acme/api", "acme/design-system"]}
    boards = {}
    if fleet_api and platform == "Darwin":
        # Only macOS capture installs the built-in Fleet Console at start. On
        # Linux a source-less entry would make the whole Settings file invalid.
        boards["fleet-console"] = {"settings": {"endpoint": fleet_api}, "secrets": {"token": "fixture-fleet"}}
    extra = json.loads(settings.get("CAPTURE_CONFIG") or "{}")
    # CAPTURE_CONFIG's web Spaces join these by ID; its own fleet-console entry replaces the one above.
    boards.update(extra.pop("webBoards", None) or {})
    config.update(extra)
    if boards:
        config["webBoards"] = boards
    files = {"state.json": state, "config.json": config}
    # The aurora fleet's token in Settings > Fleets, as a debug build keeps it
    # beside state.json: saved for the Fleet API fixture's address, or with
    # CAPTURE_FLEET_TOKEN=moved another token saved for an address the fleet
    # had before, which must never reach the fixture.
    saved = {"saved": (fleet_api, "fixture-fleet"),
             "moved": ("https://aurora-old.example.test", "fixture-fleet-moved")}.get(
                 settings.get("CAPTURE_FLEET_TOKEN"))
    if fleet_api and saved:
        token = json.dumps({"v": 1, "endpoint": saved[0], "token": saved[1]})
        files["fleet-api-tokens.json"] = {"fleet-api:aurora": token}
    return files


def jq_json(value: object) -> str:
    """JSON as `jq` prints it: two-space indents and a final newline."""
    return json.dumps(value, indent=2) + "\n"


def write_private(path: Path, text: str) -> None:
    """An owner-only file."""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as file:
        file.write(text)
    os.chmod(path, 0o600)


def install_private(source: str, destination: Path) -> None:
    shutil.copyfile(source, destination)
    os.chmod(destination, 0o600)


GH_HOSTS = """github.com:
    users:
        octo-dev:
        octo-dev_acme:
    git_protocol: https
    user: octo-dev
"""
GH_STUB = """#!/bin/sh
# Fixture gh: `gh auth token ... --user <login>` prints fixture-<login>.
[ "$1 $2" = "auth token" ] || exit 1
user=octo-dev
while [ $# -gt 0 ]; do
    [ "$1" = "--user" ] && user=$2
    shift
done
case "$user" in
    octo-dev|octo-dev_acme) echo "fixture-$user" ;;
    *) exit 1 ;;
esac
"""


# --- Backends ----------------------------------------------------------------


@dataclass
class Product:
    binary_name: str
    display_name: str
    bundle_id: str
    target_dir: Path

    @property
    def executable(self) -> Path:
        return self.target_dir / "debug" / self.binary_name


@dataclass
class Launch:
    """What a backend needs to start the capture build."""

    product: Product
    fixture: Path
    app_env: list
    which: Callable[[str], Optional[str]]
    product_shell: Callable[..., str]


@dataclass(frozen=True)
class LaunchCommand:
    """How a backend starts the capture build."""

    args: list
    env: dict
    # Whether the command's own output is the app's log, stderr.log; macOS's
    # `open` writes that file itself.
    logs_output: bool


class Backend:
    """One operating system's folders, prerequisites and launch."""

    platform = ""

    def prerequisites(self, which: Callable[[str], Optional[str]]) -> None:
        """Refuses, with the exact install command, when a tool is missing."""

    def warnings(self) -> list:
        return []

    def folders(self, home: Path) -> tuple:
        """(state directory, config directory) under the fixture home."""
        raise NotImplementedError

    def command(self, launch: Launch) -> LaunchCommand:
        raise NotImplementedError

    def stop_app(self, launch: Launch) -> None:
        """Stops an app the launched command does not own, before its fixture goes."""


def require(which: Callable[[str], Optional[str]], tool: str) -> str:
    found = which(tool)
    if found is None:
        raise CaptureError(f"capture needs {tool}", 2)
    return found


class MacBackend(Backend):
    platform = "Darwin"

    def folders(self, home: Path) -> tuple:
        state = home / "Library/Application Support/subspace"
        return state, state

    def command(self, launch: Launch) -> LaunchCommand:
        product = launch.product
        app = launch.fixture / f"{product.display_name} Capture.app"
        # scripts/product.sh is the one place a bundle is assembled.
        launch.product_shell('load_product && create_bundle "$1" "$2" "$3" "$4"', str(product.executable),
                             str(app), f"{product.bundle_id}.capture", f"{product.display_name} Capture")
        args = [require(launch.which, "open"), "-g", "-n", "-W"]
        for value in launch.app_env:
            args += ["--env", value]
        args += ["--stderr", str(launch.fixture / "stderr.log"), str(app)]
        return LaunchCommand(args, {"PATH": SYSTEM_PATH}, logs_output=False)

    def stop_app(self, launch: Launch) -> None:
        # Launch Services starts the app, so `open -W` is not its parent and
        # stopping `open` leaves it running. The bundle's executable lies in
        # this run's own fixture, so its path names this capture's app alone.
        executable = launch.fixture / f"{launch.product.display_name} Capture.app/Contents/MacOS" / \
            launch.product.binary_name
        listing = subprocess.run(["ps", "-axo", "pid=,command="], stdout=subprocess.PIPE, env={"PATH": SYSTEM_PATH})
        stop_processes(processes_running(listing.stdout.decode(errors="replace"), str(executable)))


class LinuxBackend(Backend):
    platform = "Linux"
    # Linked into the app's PATH, which holds nothing else from the caller.
    helpers = ("Xvfb", "xauth", "dbus-daemon")

    def __init__(self, os_release: Optional[str] = None, vulkan: Callable[[], bool] = has_vulkan_driver):
        self.manager = package_manager(read_os_release() if os_release is None else os_release)
        self._vulkan = vulkan

    def prerequisites(self, which: Callable[[str], Optional[str]]) -> None:
        for prerequisite in LINUX_PREREQUISITES:
            if which(prerequisite.tool) is None:
                raise CaptureError(f"Linux capture needs {prerequisite.tool}. Install it with: "
                                   f"{install_command(self.manager, prerequisite)}", 2)

    def warnings(self) -> list:
        # A warning rather than a refusal: the script fixtures run Linux
        # capture with a stub app on machines that have no Vulkan driver.
        if self._vulkan():
            return []
        return [f"Linux capture needs a Vulkan driver, and there is none in {spoken_list(VULKAN_ICD_DIRS)}. "
                f"Install one with: {install_command(self.manager, VULKAN_DRIVER)}"]

    def folders(self, home: Path) -> tuple:
        return home / ".local/state/subspace", home / ".config/subspace"

    def command(self, launch: Launch) -> LaunchCommand:
        runtime = launch.fixture / "runtime"
        runtime.mkdir(mode=0o700)
        for helper in self.helpers:
            found = Path(os.path.abspath(require(launch.which, helper)))
            os.symlink(found, launch.fixture / "bin" / helper)
        # A private display keeps window pixel readback isolated from the desktop,
        # including when the caller uses Wayland. Never inherit session sockets.
        args = [require(launch.which, "xvfb-run"), "--auto-servernum", "--auth-file",
                str(launch.fixture / "Xauthority"), f"--server-args={XVFB_SCREEN}",
                require(launch.which, "dbus-run-session"), "--", str(launch.product.executable)]
        env = env_dict([*launch.app_env, "LC_ALL=C.UTF-8", f"XDG_RUNTIME_DIR={runtime}"])
        return LaunchCommand(args, env, logs_output=True)


def processes_running(listing: str, executable: str) -> list:
    """The PIDs in `ps -o pid=,command=` output whose command runs `executable`."""
    pids = []
    for line in listing.splitlines():
        pid, _, command = line.strip().partition(" ")
        command = command.strip()
        if pid.isdigit() and (command == executable or command.startswith(executable + " ")):
            pids.append(int(pid))
    return pids


# How long a stopped process gets to exit after SIGTERM, before SIGKILL.
STOP_GRACE = 10


def escalate(send: Callable[[int], None], alive: Callable[[], bool], grace: float) -> None:
    """SIGTERM, up to `grace` seconds for it to work, then SIGKILL for whatever is left."""
    for sig in (signal.SIGTERM, signal.SIGKILL):
        if not alive():
            return
        send(sig)
        deadline = time.monotonic() + grace
        while alive() and time.monotonic() < deadline:
            time.sleep(0.05)


def stop_processes(pids: Sequence[int], grace: float = STOP_GRACE) -> None:
    def send(sig: int) -> None:
        for pid in pids:
            try:
                os.kill(pid, sig)
            except ProcessLookupError:
                pass

    escalate(send, lambda: any(process_exists(pid) for pid in pids), grace)


def linux_live_processes() -> list:
    """(pid, process group) of each live Linux process. A zombie (Z) or dead (X)
    one has stopped: a container's init may never reap an orphan."""
    live = []
    for stat in Path("/proc").glob("[0-9]*/stat"):
        try:
            fields = stat.read_bytes().rpartition(b") ")[2].split()
        except OSError:
            continue
        if fields and fields[0] not in (b"Z", b"X"):
            live.append((int(stat.parent.name), int(fields[2])))
    return live


def process_exists(pid: int) -> bool:
    if sys.platform == "linux":
        return any(live == pid for live, _ in linux_live_processes())
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


class Workload:
    """The launch command in a session of its own, so that Xvfb, D-Bus and
    the app it starts stop together, before their fixture is removed."""

    def __init__(self, args: Sequence[str], env: Mapping[str, str], log_path: Optional[Path]):
        self._log = open(log_path, "wb") if log_path else None
        output = {"stdout": self._log, "stderr": subprocess.STDOUT} if self._log else {}
        self.process = subprocess.Popen(args, env=env, stdin=subprocess.DEVNULL, start_new_session=True, **output)

    def wait(self) -> int:
        return self.process.wait()

    def group_alive(self) -> bool:
        self.process.poll()
        if sys.platform == "linux":
            return any(group == self.process.pid for _, group in linux_live_processes())
        try:
            os.killpg(self.process.pid, 0)
            return True
        except ProcessLookupError:
            return False

    def stop(self, grace: float = STOP_GRACE) -> None:
        """Stops anything left in the session."""

        def send(sig: int) -> None:
            try:
                os.killpg(self.process.pid, sig)
            except ProcessLookupError:
                pass

        escalate(send, self.group_alive, grace)
        self.process.wait()
        if self._log:
            self._log.close()


def select_backend(platform: str) -> Backend:
    backends = {"Darwin": MacBackend, "Linux": LinuxBackend}
    if platform not in backends:
        raise CaptureError(f"capture supports macOS and Linux, not {platform}", 2)
    return backends[platform]()


def env_dict(assignments: Sequence[str]) -> dict:
    """`env -i` semantics: assignments in order, a later one replacing an earlier one."""
    env = {}
    for assignment in assignments:
        name, _, value = assignment.partition("=")
        env[name] = value
    return env


# --- Fixture servers and the app's environment --------------------------------


# What capture.sh and `uv run` change. capture.sh records each one's value
# in SUBSPACE_CAPTURE_CALLER_<name> as set:<value> or unset.
CALLER_VARIABLES = ("PATH", "TMPDIR", "VIRTUAL_ENV", "UV", "UV_RUN_RECURSION_DEPTH")
CALLER_PREFIX = "SUBSPACE_CAPTURE_CALLER_"


def caller_environment(env: Mapping[str, str]) -> dict:
    """The environment capture.sh was started with, for the fixture, the
    build, the fixture servers and the product helpers. Without
    capture.sh's records, the environment is used as it is."""
    result = {name: value for name, value in env.items() if not name.startswith(CALLER_PREFIX)}
    for name in CALLER_VARIABLES:
        recorded = env.get(CALLER_PREFIX + name)
        if recorded == "unset":
            result.pop(name, None)
        elif recorded is not None and recorded.startswith("set:"):
            result[name] = recorded[len("set:"):]
    return result


def subspace_api_args(settings: Settings, irc_port: str) -> list:
    """The Subspace API fixture's arguments, before any Fleet API address."""
    args = ["--port", "0", "--access-jwt", "fixture-access"]

    def flag(name: str, *flags: str) -> None:
        if settings.on(name):
            args.extend(flags)

    def value(name: str, *flags: str) -> None:
        if settings.on(name):
            args.extend([*flags, settings.get(name)])

    flag("CAPTURE_NO_UPDATES_STREAM", "--no-updates-stream")
    flag("CAPTURE_NO_EVIDENCE", "--no-evidence")
    value("CAPTURE_CHANGE_AFTER", "--change-after")
    value("CAPTURE_DECISION_SCENARIO", "--decision-scenario")
    flag("CAPTURE_IRC_CREDENTIAL", "--irc-credential")
    flag("CAPTURE_HEADSCALE_SETTINGS", "--headscale-settings")
    value("CAPTURE_PHONE_PAIRING", "--headscale-settings", "--phone-pairing")
    flag("CAPTURE_FLEET_CHECKOUT", "--fleet-checkout")
    flag("CAPTURE_MEMBER_MANAGEMENT", "--member-management")
    flag("CAPTURE_INITIATIVE_SETTINGS", "--initiative-settings")
    flag("CAPTURE_NO_MEMBERSHIPS", "--no-memberships")
    value("CAPTURE_DIRECT_PROJECT_ROLE", "--direct-project-role")
    value("CAPTURE_INITIATIVES_DELAY", "--initiatives-delay")
    flag("CAPTURE_FLEET", "--fleet")
    flag("CAPTURE_SHARED_FLEETS", "--shared-fleets")
    value("CAPTURE_SECONDARY_FLEET_IRC_PORT", "--secondary-fleet-irc-port")
    if settings.on("CAPTURE_MANAGED_IRC"):
        args += ["--managed-irc", settings.get("CAPTURE_MANAGED_IRC"), "--fleet", "--irc-credential"]
    if irc_port:
        args += ["--fleet-irc-port", irc_port]
    return args


def fleet_api_args(settings: Settings) -> list:
    args = ["--port", "0", "--token", "fixture-fleet", "--log-requests"]
    if settings.on("CAPTURE_FLEET_TICK"):
        args += ["--tick", settings.get("CAPTURE_FLEET_TICK")]
    if settings.on("CAPTURE_FLEET_STALE"):
        args.append("--stale-overview")
    if settings.on("CAPTURE_CREW_DETAIL_MODE"):
        args += ["--crew-detail-mode", settings.get("CAPTURE_CREW_DETAIL_MODE")]
    if settings.on("CAPTURE_FLEET_REFUSE_DIFF_PAGES"):
        args += ["--tick", "0", "--refuse-diff-pages"]
    return args


def app_environment(settings: Settings, home: Path, fixture: Path, out: Path, steps: str,
                    github: str, subspace_api: str, config_dir: Path) -> list:
    """The app's whole environment, in order; a later assignment wins."""
    env = [
        f"HOME={home}", f"XDG_CONFIG_HOME={home}/.config", f"XDG_DATA_HOME={home}/.local/share",
        f"XDG_STATE_HOME={home}/.local/state", f"XDG_CACHE_HOME={home}/.cache",
        f"GH_CONFIG_DIR={fixture}/gh", "GH_TOKEN=", "GITHUB_TOKEN=",
        f"PATH={fixture}/bin:{SYSTEM_PATH}", "SUBSPACE_GUI_LOGIN_PATH=0",
        f"SUBSPACE_GITHUB_API_URL={github}", f"SUBSPACE_GITHUB_OAUTH_URL={github}", "SUBSPACE_IDENTITY_PROVIDER=",
        f"SUBSPACE_CAPTURE_DIR={out}", f"SUBSPACE_CAPTURE_STEPS={steps}",
    ]
    if settings.on("CAPTURE_API_UNREACHABLE"):
        # Port 9 (discard) on loopback, where no capture server listens.
        subspace_api = "http://127.0.0.1:9"
    if not settings.on("CAPTURE_NO_API") and not settings.on("CAPTURE_STARTUP_FAILURE"):
        env += [f"SUBSPACE_API_URL={subspace_api}/api", f"SUBSPACE_API_ACCESS_JWT_FILE={fixture}/access-jwt"]
    if settings.on("CAPTURE_STARTUP_FAILURE"):
        env += ["SUBSPACE_CAPTURE_STARTUP_FAILURE=1", f"SUBSPACE_DESKTOP_DIR={config_dir}",
                "SUBSPACE_IDENTITY_PROVIDER=pairing"]
    if settings.on("CAPTURE_MOVE_UNCONFIRMED"):
        env.append("SUBSPACE_CAPTURE_MOVE_UNCONFIRMED=1")
    if settings.on("CAPTURE_HEADSCALE_SETTINGS") or settings.on("CAPTURE_PHONE_PAIRING"):
        env.append(f"SUBSPACE_CAPTURE_HEADSCALE_PROFILE={fixture}/paired-profile")
    if settings.on("CAPTURE_UPLOAD_SCENARIO"):
        env.append(f"SUBSPACE_CAPTURE_UPLOAD_SCENARIO={settings.get('CAPTURE_UPLOAD_SCENARIO')}")
    return env


def free_port() -> str:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return str(sock.getsockname()[1])


def port_open(port: str) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", int(port)), timeout=1):
            return True
    except OSError:
        return False


def which_in(env: Mapping[str, str]) -> Callable[[str], Optional[str]]:
    """Finds a tool on `env`'s PATH, not this process's."""
    return lambda tool: shutil.which(tool, path=env.get("PATH", os.defpath))


def read_log(path: Path) -> str:
    return path.read_text(errors="replace") if path.exists() else ""


class Run:
    """One capture: its fixture directory, servers and launch."""

    def __init__(self, root: Path, out: Path, steps: str, env: Mapping[str, str], backend: Backend):
        self.root = root
        self.out = out
        self.steps = steps
        self.env = dict(env)
        self.settings = Settings(env)
        self.backend = backend
        self.servers = []
        self.fixture: Optional[Path] = None
        self.launch: Optional[Launch] = None
        self.workload: Optional[Workload] = None
        self.which = which_in(self.env)

    def product_shell(self, script: str, *args: str) -> str:
        """Runs `script` after sourcing scripts/product.sh, and returns its output."""
        command = ["bash", "-c", f'set -euo pipefail; root="$0"; source "$root/scripts/product.sh"; {script}',
                   str(self.root), *args]
        result = subprocess.run(command, env=self.env, cwd=self.root, stdout=subprocess.PIPE)
        if result.returncode:
            raise CaptureError("capture: scripts/product.sh failed", result.returncode)
        return result.stdout.decode()

    def load_product(self) -> Product:
        output = self.product_shell('load_product; printf "%s\\n" "$binary_name" "$display_name" "$bundle_id" '
                                    '"$target_dir"')
        binary_name, display_name, bundle_id, target_dir = output.splitlines()[-4:]
        return Product(binary_name, display_name, bundle_id, Path(target_dir))

    def build(self, product: Product) -> None:
        features = ["--features", "capture"]
        # The debug-only terminal needs Zig, which the terminal mise environment
        # (`make capture` sets MISE_ENV=terminal) provides.
        if self.which("zig"):
            features += ["--features", "terminal"]
        if self.settings.on("CAPTURE_FEATURES"):
            features += ["--features", self.settings.get("CAPTURE_FEATURES")]
        status = subprocess.call([require(self.which, "cargo"), "build", "--locked", "-p", product.binary_name,
                                  *features], env=self.env, cwd=self.root)
        if status:
            raise CaptureError("capture: the capture build failed", status)

    def start(self, args: Sequence[str], log_name: str) -> Path:
        log_path = self.fixture / log_name
        with open(log_path, "wb") as log:
            self.servers.append(subprocess.Popen(args, env=self.env, cwd=self.root, stdin=subprocess.DEVNULL,
                                                 stdout=log, stderr=subprocess.STDOUT))
        return log_path

    def start_python(self, script: str, args: Sequence[str], log_name: str) -> Path:
        return self.start([sys.executable, "-u", str(self.root / "scripts" / script), *args], log_name)

    @staticmethod
    def server_address(log_path: Path) -> str:
        """The loopback address a fixture server reports in its log."""
        for _ in range(100):
            found = SERVER_ADDRESS.search(read_log(log_path))
            if found:
                return found.group(0)
            time.sleep(0.1)
        raise CaptureError(f"fixture server did not start:\n{read_log(log_path)}")

    def start_servers(self) -> tuple:
        """Starts the fixture servers and returns the GitHub, Subspace API and Fleet API addresses."""
        settings = self.settings
        github_log = self.start_python("github_test_server.py", [
            "--port", "0", "--runs-delay", settings.get("CAPTURE_RUNS_DELAY") or "0",
            "--item-delay", settings.get("CAPTURE_ITEM_DELAY") or "0"], "github.log")
        managed_port = free_port() if settings.on("CAPTURE_MANAGED_IRC") else ""
        api_args = subspace_api_args(settings, managed_port or settings.get("CAPTURE_FLEET_IRC_PORT"))
        fleet_api = ""
        if settings.on("CAPTURE_FLEET_API"):
            fleet_log = self.start_python("fleet_api_test_server.py", fleet_api_args(settings), "fleet-api.log")
            fleet_api = self.server_address(fleet_log)
            # The Subspace API fixture's aurora fleet records this address.
            api_args += ["--fleet-api-url", fleet_api]
        api_log = self.start_python("subspace_api_test_server.py", api_args, "subspace-api.log")
        github = self.server_address(github_log)
        subspace_api = self.server_address(api_log)
        if managed_port:
            ergo_log = self.start([str(self.root / "scripts/capture-managed-irc.sh"), str(self.fixture),
                                   subspace_api, managed_port], "ergo.log")
            for _ in range(100):
                if port_open(managed_port):
                    break
                time.sleep(0.1)
            else:
                sys.stderr.write(read_log(ergo_log))
                raise CaptureError("capture: managed IRC did not start")
        return github, subspace_api, fleet_api

    def write_home(self, fleet_api: str) -> tuple:
        settings, fixture = self.settings, self.fixture
        home = fixture / "home"
        state_dir, config_dir = self.backend.folders(home)
        for directory in (state_dir, config_dir, fixture / "gh", fixture / "bin", home / ".config",
                          home / ".local/share", home / ".local/state", home / ".cache"):
            directory.mkdir(parents=True, exist_ok=True)
        # A terminal session's default prompt names the real user and host; the
        # fixture shells say octo-dev@fixture instead.
        (home / ".zshrc").write_text("PROMPT='octo-dev@fixture %1~ %# '\n")
        (home / ".bashrc").write_text("PS1='octo-dev@fixture \\W \\$ '\n")
        if not settings.on("CAPTURE_NO_GH"):
            (fixture / "gh/hosts.yml").write_text(GH_HOSTS)
        (fixture / "bin/gh").write_text(GH_STUB)
        (fixture / "bin/gh").chmod(0o755)
        # A first run has neither file: the app records a new install's theme.
        if not settings.on("CAPTURE_FIRST_RUN"):
            for name, value in settings_files(settings, fleet_api, self.backend.platform).items():
                write_private((config_dir if name == "config.json" else state_dir) / name, json.dumps(value))
        self.copy_option_files(config_dir)
        self.write_pairing_files(config_dir)
        return home, config_dir

    def copy_option_files(self, config_dir: Path) -> None:
        """The settings files the caller supplies, where the app keeps each one."""
        settings = self.settings
        if settings.on("CAPTURE_AGENTSVIEW_CONFIG"):
            (config_dir / "agentsview").mkdir(mode=0o700)
            install_private(settings.get("CAPTURE_AGENTSVIEW_CONFIG"), config_dir / "agentsview/config.json")
        if settings.on("CAPTURE_FLEET_SITES"):
            install_private(settings.get("CAPTURE_FLEET_SITES"), config_dir / "fleet-sites.json")
        if settings.on("CAPTURE_IRC_CONFIG"):
            (config_dir / "irc").mkdir(mode=0o700)
            install_private(settings.get("CAPTURE_IRC_CONFIG"), config_dir / "irc/config.json")
        if settings.on("CAPTURE_TSX_PACKAGE"):
            package = settings.get("CAPTURE_TSX_PACKAGE")
            app_id = tsx_app_id(Path(package))
            (config_dir / "tsx/packages").mkdir(parents=True, exist_ok=True)
            install_private(package, config_dir / f"tsx/packages/{app_id}.nshpkg")
            if settings.on("CAPTURE_TSX_KEY"):
                (config_dir / "tsx/installs.json").write_text(
                    jq_json({app_id: [settings.get("CAPTURE_TSX_KEY"), "capture"]}))

    def write_pairing_files(self, config_dir: Path) -> None:
        """The connection file of a startup failure, and the paired Headscale profile."""
        settings = self.settings
        failure = settings.get("CAPTURE_STARTUP_FAILURE")
        if failure:
            transport = "system" if failure == "system" else "embedded"
            write_private(config_dir / "connection.json",
                          jq_json({"api_url": "https://api.example.test", "pairing_transport": transport}))
            if failure == "headscale-error":
                write_private(config_dir / "embedded-network.json", "{}\n")
        if settings.on("CAPTURE_HEADSCALE_SETTINGS") or settings.on("CAPTURE_PHONE_PAIRING"):
            profile = self.fixture / "paired-profile"
            profile.mkdir(parents=True, exist_ok=True)
            if settings.on("CAPTURE_PHONE_PAIRING"):
                pem = (self.root / "clients/subspace-api/tests/private-root.pem").read_text()
                text = jq_json({"control_url": "https://headscale.example.test", "api_ca_pem": pem})
            else:
                text = '{"control_url":"https://headscale.example.test"}\n'
            (profile / "embedded-network.json").write_text(text)

    def keep_logs(self, home: Path, fleet_api: str) -> None:
        names = ["stderr.log", "github.log", "subspace-api.log"]
        if fleet_api:
            names.append("fleet-api.log")
        if self.settings.on("CAPTURE_MANAGED_IRC"):
            names.append("ergo.log")
        for name in names:
            shutil.copy(self.fixture / name, self.out)
        for log in home.rglob("*.log"):
            if log.is_file():
                shutil.copy(log, self.out)

    def capture(self) -> None:
        product = self.load_product()
        self.build(product)
        self.fixture = Path(tempfile.mkdtemp(prefix="subspace-capture.", dir=self.env.get("TMPDIR") or "/tmp"))
        write_private(self.fixture / "access-jwt", "fixture-access\n")
        github, subspace_api, fleet_api = self.start_servers()
        home, config_dir = self.write_home(fleet_api)
        app_env = app_environment(self.settings, home, self.fixture, self.out, self.steps, github, subspace_api,
                                  config_dir)
        self.launch = Launch(product, self.fixture, app_env, self.which, self.product_shell)
        command = self.backend.command(self.launch)
        stderr_log = self.fixture / "stderr.log"
        self.workload = Workload(command.args, command.env, stderr_log if command.logs_output else None)
        status = self.workload.wait()
        lines = read_log(stderr_log).splitlines()
        reported = [line for line in lines if "captured" in line or "capture failed" in line] or lines[-5:]
        if reported:
            print("\n".join(reported), flush=True)
        if self.settings.on("CAPTURE_KEEP_LOG"):
            self.keep_logs(home, fleet_api)
        captured = any(line.startswith("captured ") for line in lines)
        if status or any("capture failed:" in line for line in lines) or not captured:
            raise CaptureError("capture failed; use CAPTURE_KEEP_LOG=1 to retain diagnostic logs")

    def close(self) -> None:
        """Stops the launch and the app, then the fixture servers, and removes
        the fixture last, after everything that used it has gone."""
        try:
            if self.workload:
                self.workload.stop()
            if self.launch:
                self.backend.stop_app(self.launch)
        finally:
            for server in self.servers:
                if server.poll() is None:
                    server.terminate()
            for server in self.servers:
                try:
                    server.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait()
            if self.fixture:
                shutil.rmtree(self.fixture, ignore_errors=True)


def host_platform(env: Mapping[str, str]) -> str:
    """`uname -s` from the caller's PATH, which the script fixtures stub."""
    uname = which_in(env)("uname")
    if uname is None:
        import platform
        return platform.system()
    return subprocess.run([uname, "-s"], stdout=subprocess.PIPE, check=True).stdout.decode().strip()


def main(argv: Sequence[str], environ: Mapping[str, str]) -> int:
    if argv[:1] in (["-h"], ["--help"]):
        sys.stdout.write(help_text())
        return 0
    if not argv or not argv[0]:
        raise CaptureError(USAGE)
    env = caller_environment(environ)
    root = Path(env.get("SUBSPACE_RUN_APP_ROOT") or os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
    out = Path(argv[0])
    steps = (argv[1] if len(argv) > 1 else "") or DEFAULT_STEPS
    out.mkdir(parents=True, exist_ok=True)
    out = Path(os.path.abspath(out))
    os.chdir(root)
    backend = select_backend(host_platform(env))
    validate(Settings(env))
    backend.prerequisites(which_in(env))
    for warning in backend.warnings():
        print(warning, file=sys.stderr)
    run = Run(root, out, steps, env, backend)
    try:
        run.capture()
    finally:
        # A second signal must not cut the cleanup short.
        with signals_ignored():
            run.close()
    return 0


def host_signals(names: Sequence[str], module: object = signal) -> tuple:
    """The named signals this host has: Windows, for one, has no SIGHUP."""
    return tuple(getattr(module, name) for name in names if hasattr(module, name))


# Each ends the capture with status 128 + its number, after the cleanup.
STOP_SIGNALS = host_signals(("SIGTERM", "SIGINT", "SIGHUP"))


def stop(signum: int, _frame: object) -> None:
    raise SystemExit(128 + signum)


@contextlib.contextmanager
def signals_ignored():
    saved = {sig: signal.signal(sig, signal.SIG_IGN) for sig in STOP_SIGNALS}
    try:
        yield
    finally:
        for sig, handler in saved.items():
            signal.signal(sig, handler)


if __name__ == "__main__":
    for stop_signal in STOP_SIGNALS:
        signal.signal(stop_signal, stop)
    try:
        sys.exit(main(sys.argv[1:], os.environ))
    except CaptureError as error:
        print(error, file=sys.stderr)
        sys.exit(error.status)
