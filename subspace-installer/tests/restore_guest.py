"""Run a real `install.sh upgrade --restore FILE` on a disposable VM that already runs a fleet (SUB-175).

Run as root, from a root-owned clean archive of this driver, on a VM marked disposable (/etc/subspace-disposable):

  /usr/bin/python3 -I -B DRIVER/subspace-installer/tests/restore_guest.py --yes \\
      --installer A_ARCHIVE --installer-sha A_SHA [--cases control,...] [--evidence DIR] [--keep]

A is the installer under test: a root-owned clean archive of exactly A_SHA (its SOURCE_COMMIT file). B is A plus one
trivial commit, made here in a temporary repository. Both are packed by their own pack-payload.sh and published into
/opt/subspace/bootstrap before each run, as an update publishes its installer. Each run is
`install.sh upgrade --config /root/fleet/fleet.json`, from that bootstrap, in a transient unit, while this driver
holds the setup lock as install.sh's callers do; install.sh takes the installer lock itself.

Set-up upgrades the fleet to A with the network up. Then each case starts from B (a normal upgrade, network up),
damages one thing, and restores A with --restore. The control case is the normal upgrade from A to B itself.

A case passes when the run exits 0, the installed files are exactly A's manifest, and within SETTLE_SECONDS every
fleet unit that was active after set-up is active again and, with the Chief Engineer installed, its own gateway, API
and IRC probes answer. Its result is "passed", "failed", or "open item" when it stopped at one of the
design's known open items (OPEN_ITEMS); only "passed" counts as passing.

Network changes are one nft table that is never saved, so a reboot drops it. It acts only on traffic leaving by the
default routes' interfaces, from the VM or its containers, so loopback and container bridges are untouched, and
established connections are kept. A transient timer deletes the table even if this driver dies. Damage is undone afterwards.
Evidence is written after every step to --evidence (default /root/restore-guest/), with secrets and settings
values redacted; a log tail that cannot be redacted is left out.
"""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time

APP, STATE = Path("/opt/subspace-fleet"), Path("/var/lib/subspace-fleet")
ETC, INPUTS = Path("/etc/subspace-fleet"), Path("/root/fleet")
BOOTSTRAP = Path("/opt/subspace/bootstrap")
SETUP_LOCK = Path("/run/subspace-setup.lock")
RESTORE_FILE = Path("/run/subspace-restore-guest/restore.json")  # Root's, in directories only root can write.
MARKER = Path("/etc/subspace-disposable")
TABLE = "subspace_restore_guest"
UNDO = "subspace-restore-guest-network-undo"
RUN = "subspace-restore-guest-run"
UNDO_MINUTES = 60
SETTLE_SECONDS = 180
MIRRORS_TIMER, MIRRORS_SERVICE = "subspace-fleet-mirrors.timer", "subspace-fleet-mirrors.service"
TRANSIENT = ("activating", "deactivating", "reloading")
# The Chief Engineer's own endpoint probes, run as its account from the installed library (engineer.py, engineer_model).
PROBE = """import json, sys
sys.path.insert(0, "/opt/subspace-fleet/lib")
from pathlib import Path
from engineer import Fleet, load_config
from engineer_model import API_CHECK, GATEWAY_CHECK, IRC_CHECK, OFFICER_CHECK
found = Fleet(load_config(Path("/etc/subspace-fleet/engineer.json"))).scan().endpoints
print(json.dumps({name: found.get(check) for name, check in
                  (("gateway", GATEWAY_CHECK), ("api", API_CHECK), ("irc", IRC_CHECK), ("officer", OFFICER_CHECK))}))
"""
RUN_SECONDS = 2700
CASES = ("control", "missing-directory", "missing-checkout", "offline", "changed-origin", "damaged-git", "killed",
         "git-host-down", "older-stargate", "older-stargate-offline")
FIRST = CASES[:4]
OPEN_ITEMS = {"mise": "mise with a version prefix", "compose": "the local IRC image build",
              "docker": "the local IRC image build", "fleetctl": "fleetctl register with a remote API"}
PLAIN = frozenset({"subspace", "stargate", "gateway", "captain", "rearadmiral", "workspace", "repository", "default",
                   "opencode", "claude", "codex", "hourly", "daily", "weekly", "local", "remote", "public", "private",
                   "enabled", "disabled", "postgresql", "sqlite", "github", "origin"})
TOKEN = re.compile(r"(gh[pousr]_|github_pat_|sk-|xox[abp]-|Bearer\s)\S+")


SECRETS = None  # The values to redact (secret_values), once main() has read them; until then no stderr is shown.


def reason(done):
    """The last non-empty line of a command's stderr, redacted, or None while the secrets are not loaded."""
    line = next((line for line in reversed((done.stderr or "").splitlines()) if line.strip()), "")
    return redact(line.strip(), SECRETS) if line and SECRETS is not None else None


def run(*argv, timeout=120, check=True, **options):
    done = subprocess.run([str(arg) for arg in argv], capture_output=True, text=True, timeout=timeout, **options)
    if check and done.returncode:
        why = reason(done)
        raise RuntimeError(f"{argv[0]} {argv[1] if len(argv) > 1 else ''} failed (exit {done.returncode})"
                           + (f": {why}" if why else ""))
    return done


# payload.py imports its neighbours from its own folder, which -I would take off the path: -E -s keep the
# environment and the user's site out instead.
PAYLOAD_PYTHON = ("/usr/bin/python3", "-E", "-s", "-B")


# Inputs and safety.

def require_ready(installer, sha, driver):
    from engineer_acceptance_update import require_disposable
    from engineer_check_group_guest import require_archive
    require_disposable(MARKER)
    for tool in ("/usr/sbin/nft", "/usr/bin/systemd-run", "/usr/bin/git"):
        if not os.access(tool, os.X_OK):
            raise RuntimeError(f"{tool} is needed")
    for path in (INPUTS / "fleet.json", APP / "lib/installer-payload.sha256", BOOTSTRAP):
        if not path.exists():
            raise RuntimeError(f"{path} is missing: this test needs a working fleet")
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise RuntimeError("--installer-sha must be a full commit SHA")
    for archive in (installer, driver):
        require_archive(archive)
    named = (installer / "SOURCE_COMMIT").read_text().strip() if (installer / "SOURCE_COMMIT").is_file() else ""
    if named != sha:
        raise RuntimeError(f"{installer}/SOURCE_COMMIT is {named or 'missing'}, not {sha}")


def hold_setup_lock():
    """The setup lock, as subspace-setup and the Engineer's lease take it, held until this driver exits."""
    descriptor = os.open(SETUP_LOCK, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    if os.fstat(descriptor).st_uid != 0:
        raise RuntimeError(f"{SETUP_LOCK} is not root's")
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise RuntimeError("another setup run holds the setup lock; try again when it ends") from None
    return descriptor


# Redaction: every string value of the fleet's settings and secrets, and anything shaped like a token.

def secret_values(settings, secrets):
    """The strings to redact: every string in the secret inputs (files and JSON), and fleet.json's string values of
    6 characters or more but plain words (PLAIN). None when an input cannot be read."""
    values = set()

    def walk(data, shortest=3, plain=()):
        if isinstance(data, dict):
            for value in data.values():
                walk(value, shortest, plain)
        elif isinstance(data, list):
            for value in data:
                walk(value, shortest, plain)
        elif isinstance(data, str) and len(data) >= shortest and data.lower() not in plain:
            values.add(data)

    try:
        walk(json.loads(settings.read_text()), 6, PLAIN)
    except (OSError, ValueError):
        return None
    for path in secrets:
        try:
            if path.is_dir():
                for file in (Path(folder) / name for folder, _, names in os.walk(path) for name in names):
                    values.update(line.strip() for line in file.read_text(errors="replace").splitlines()
                                  if len(line.strip()) >= 8)
            elif path.exists():
                walk(json.loads(path.read_text()))
        except (OSError, ValueError):
            return None
    return values


def redact(text, values):
    if values is None:
        return None
    for value in sorted(values, key=len, reverse=True):
        text = text.replace(value, "[redacted]")
    lines = [TOKEN.sub(r"\1[redacted]", line) for line in text.splitlines()]
    return "\n".join("[redacted]" if "-----BEGIN" in line or "PRIVATE KEY" in line else line for line in lines)


# Versions: packing, publishing and checking what is installed.

def make_b(installer, work):
    """B: A's payload roots in a temporary repository, committed, plus one trivial commit to an installed file,
    so going back to A rewrites a file before the manifest (identical files are never rewritten)."""
    tree = work / "b"
    tree.mkdir()
    for root in (installer / "subspace-installer/host-payload/roots").read_text().splitlines():
        if root and not root.startswith("#") and (installer / root).exists():
            (tree / root).parent.mkdir(parents=True, exist_ok=True)
            shutil.copytree(installer / root, tree / root, symlinks=True)
    git = ("git", "-C", tree, "-c", "user.name=Restore Guest", "-c", "user.email=restore-guest@example.com",
           "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null")  # Whatever root's own Git config says.
    run(*git, "init", "--quiet")
    run(*git, "add", "-A", "--force")  # Nothing in the payload may be left out by an ignore rule.
    run(*git, "commit", "--quiet", "-m", "A's payload")
    with (tree / "subspace-installer/lib/payload_manifest.py").open("a") as script:
        script.write("# restore guest: version B\n")
    run(*git, "commit", "--quiet", "-am", "chore: version B for the restore guest test")
    return tree, run(*git, "rev-parse", "HEAD").stdout.strip()


def pack(tree, out):
    out.mkdir()
    run("/bin/sh", tree / "subspace-installer/pack-payload.sh", out, tree, cwd=tree, timeout=600)
    return out


def publish(payload):
    """Put a packed payload at /opt/subspace/bootstrap, root-owned and unwritable by others, as receive-payload.sh
    does (its launcher included)."""
    stage = Path(tempfile.mkdtemp(prefix="bootstrap.new.", dir=BOOTSTRAP.parent))
    run("tar", "--warning=no-unknown-keyword", "--no-same-owner", "-xzf", payload / "payload.tgz", "-C", stage)
    shutil.copyfile(payload / "source.json", stage / "source.json")
    run("chown", "-hR", "root:root", stage)
    run("chmod", "-R", "go-w", stage)
    stage.chmod(0o755)
    shutil.copyfile(stage / "subspace-installer/vm/setup-launcher.sh", f"{BOOTSTRAP}.setup.new")
    os.chmod(f"{BOOTSTRAP}.setup.new", 0o755)
    os.replace(f"{BOOTSTRAP}.setup.new", f"{BOOTSTRAP}.setup")
    aside = BOOTSTRAP.with_name(f"bootstrap.old.{os.getpid()}")
    BOOTSTRAP.rename(aside)
    stage.rename(BOOTSTRAP)
    shutil.rmtree(aside)


def manifest_of(payload, work):
    """(manifest text, check directory) for a packed payload, from its own payload.py --snapshot."""
    tree, check = Path(tempfile.mkdtemp(dir=work)), Path(tempfile.mkdtemp(dir=work))
    run("tar", "--no-same-owner", "-xzf", payload / "payload.tgz", "-C", tree)
    script = tree / "subspace-installer/lib/payload.py"
    run(*PAYLOAD_PYTHON, script, "--snapshot", check, APP)
    return (check / "installer-payload.sha256").read_text(), (script, check)


def installed(versions):
    """Which version's manifest the installed one is, and whether every installed file matches it."""
    try:
        text = (APP / "lib/installer-payload.sha256").read_text()
    except OSError:
        return {"version": "unreadable"}
    name = next((name for name, (manifest, _) in versions.items() if manifest == text), "other")
    found = {"version": name, "manifestSha256": hashlib.sha256(text.encode()).hexdigest()}
    if name in versions:
        script, check = versions[name][1]
        verified = run(*PAYLOAD_PYTHON, script, "--verify-installed", check, APP, check=False)
        found["filesMatch"] = verified.returncode == 0
        if verified.returncode:  # The files differ, or the check could not run: its own last line says which.
            found["verifyError"] = reason(verified) or f"exit {verified.returncode}"
    return found


# The one place that knows --restore and its file's format (Io's part 1). A second Stargate build goes here too.

def current_build():
    """The Stargate build the gateway is set to run, as the restore file names it, named as the installer names it
    (gateway.json's entrypoint, two levels up)."""
    directory = Path(json.loads((ETC / "gateway.json").read_text())["entrypoint"]).parent.parent
    if directory.parent != APP / "src" or not directory.name.startswith("stargate-"):
        raise RuntimeError("the gateway's Stargate build is not under the installed sources")
    repository, commit = (directory / ".git/subspace-source").read_text().split("\n")[:2]
    receipt = hashlib.sha256((directory / ".git/subspace-build.json").read_bytes()).hexdigest()
    return {"repository": repository, "commit": commit, "directory": directory.name, "receipt": receipt}


def restore_arguments(manifest, build=None):
    """--restore FILE (lib/install_restore.py's format): the running installer's manifest digest, and build, a
    captured current_build(), or the one the gateway is set to run now."""
    record = {"version": 1, "manifest": hashlib.sha256(manifest.encode()).hexdigest(),
              "stargate": build or current_build()}
    RESTORE_FILE.parent.mkdir(mode=0o700, exist_ok=True)
    staged = RESTORE_FILE.with_suffix(".new")
    staged.write_text(json.dumps(record))
    staged.chmod(0o600)
    staged.replace(RESTORE_FILE)
    return "--restore", str(RESTORE_FILE)


# Network: one unsaved nft table, undone by a transient timer if the driver dies.

def uplinks():
    """The interfaces of the default routes, IPv4 and IPv6: the only way out of the VM. Loopback and container
    bridges (docker0, br-*) are not among them, so the fleet still reaches its own containers."""
    found = set()
    for family in ("-4", "-6"):
        for route in json.loads(run("ip", "-j", family, "route", "show", "default", check=False).stdout or "[]"):
            if re.fullmatch(r"[A-Za-z0-9_.-]{1,15}", route.get("dev", "")):
                found.add(route["dev"])
    if not found:
        raise RuntimeError("no default route: nothing to drop or count")
    return sorted(found)


def ruleset(mode, devices, git_hosts=()):
    """The table: for traffic leaving by devices, from the VM itself (output) or its containers (forward),
    established connections kept; mode "count" counts and allows each new connection, "drop" drops it, and "git"
    drops the Git hosts' addresses and counts the rest. Everything else is left alone."""
    rules = []
    for device in devices:
        out = f'oifname "{device}"'
        rules.append(f"{out} ct state established,related accept")
        if mode == "git":
            rules += [f'{out} {"ip6" if ":" in address else "ip"} daddr {address} counter name blocked log prefix '
                      f'"{TABLE} drop " drop' for address in git_hosts]
        rules.append(f'{out} ct state new counter name conns log prefix "{TABLE} new " '
                     f'{"drop" if mode == "drop" else "accept"}')
    chains = "".join(f" chain {name} {{\n  type filter hook {name} priority -10; policy accept;\n  "
                     + "\n  ".join(rules) + "\n }\n" for name in ("output", "forward"))
    return f"table inet {TABLE} {{\n counter conns {{}}\n counter blocked {{}}\n{chains}}}\n"


def network(mode, git_hosts=()):
    restore_network()
    run("systemd-run", f"--unit={UNDO}", f"--on-active={UNDO_MINUTES}min", "--timer-property=AccuracySec=1s",
        "/usr/sbin/nft", "delete", "table", "inet", TABLE)
    run("/usr/sbin/nft", "-f", "-", input=ruleset(mode, uplinks(), git_hosts))


def restore_network():
    run("/usr/sbin/nft", "delete", "table", "inet", TABLE, check=False)
    run("systemctl", "stop", f"{UNDO}.timer", f"{UNDO}.service", check=False)


def outbound(since):
    """New outbound connections the table saw since the run started: its counters and the logged destinations."""
    counters = run("/usr/sbin/nft", "-j", "list", "counters", "table", "inet", TABLE, check=False).stdout
    seen = {}
    try:
        for item in json.loads(counters)["nftables"]:
            if "counter" in item:
                seen[item["counter"]["name"]] = item["counter"]["packets"]
    except (ValueError, KeyError):
        pass
    log = run("journalctl", "-k", "--no-pager", "-o", "cat", f"--since=@{int(since)}", check=False).stdout
    places = sorted({" ".join(re.findall(r"(?:DST|PROTO|DPT)=\S+", line)) for line in log.splitlines()
                     if TABLE in line})
    return {"newConnections": seen.get("conns", 0), "gitHostDropped": seen.get("blocked", 0),
            "destinations": places[:50]}


# The fleet: officers, units, repositories.

def officers(cfg):
    """(rear admiral ID, [captain IDs]) from fleet.json as its author writes it (fleet.example.json)."""
    return cfg["rearAdmiral"]["id"], [person["id"] for person in cfg.get("captains", [])]


def git_hosts(cfg):
    """The host of each repository's URL (fleet.json's repositories: a list of {"id", "url"})."""
    return sorted({re.sub(r"^[a-z+]+://(?:[^@/]+@)?([^/:]+).*$", r"\1", repo["url"])
                   for repo in cfg.get("repositories", [])})


def prefix_pinned(cfg):
    """Whether fleet.json pins a toolchain by a version prefix (such as node 24), not an exact X.Y.Z."""
    return any(not re.fullmatch(r"\d+\.\d+\.\d+", str(version)) for version in (cfg.get("toolchains") or {}).values())


def working_directory(officer):
    return Path(json.loads((ETC / f"engine-{officer}.json").read_text())["directory"])


def units():
    """Every subspace-fleet-* unit's active state, without the services a timer starts, which come and go."""
    listed = run("systemctl", "list-units", "--all", "--plain", "--no-legend", "subspace-fleet-*").stdout
    states = {line.split()[0]: line.split()[2] for line in listed.splitlines() if line.split()}
    return {unit: state for unit, state in states.items()
            if not (unit.endswith(".service") and unit.removesuffix(".service") + ".timer" in states)
            and not unit.startswith("subspace-fleet-engineer-attempt-")}


def endpoints():
    """The Engineer's probes ({gateway, api, irc, officer}: true, false or null), or None without the Engineer."""
    if not (ETC / "engineer.json").exists():
        return None
    done = run("/usr/sbin/runuser", "-u", "ss-fleet-engineer", "--", "/usr/bin/python3", "-I", "-B", "-c", PROBE,
               check=False, cwd="/")
    try:
        return json.loads(done.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError):
        return {"error": f"the probe failed (exit {done.returncode})"}


def answering(found):
    """Whether the gateway answers, and the API and IRC too where the fleet has them (null: not this fleet's)."""
    return found is None or (found.get("gateway") is True and found.get("api") in (True, None)
                             and found.get("irc") in (True, None))


def settle(expected=None, besides=(), *, read=units, probe=endpoints, clock=time.monotonic, sleep=time.sleep):
    """Poll for up to SETTLE_SECONDS until every expected unit (but besides) is active, or with expected None until
    no unit is still starting or stopping, and the probes answer. (units, endpoints, the units still down,
    seconds taken.)"""
    start = clock()
    while True:
        states, found = read(), probe()
        if expected is None:
            down = sorted(unit for unit, state in states.items() if state in TRANSIENT)
        else:
            down = sorted(unit for unit in expected if unit not in besides and states.get(unit) != "active")
        if not down and answering(found) or clock() - start >= SETTLE_SECONDS:
            return states, found, down, round(clock() - start, 1)
        sleep(5)


def why(unit, since, secrets):
    """A unit's result and exit status, and its redacted journal since the run started."""
    shown = run("systemctl", "show", unit, "-p", "ActiveState,Result,ExecMainStatus", check=False).stdout
    journal = run("journalctl", "-u", unit, "--no-pager", "-o", "cat", f"--since=@{int(since)}", "-n", "20",
                  check=False).stdout
    tail = redact(journal, secrets)
    return {**dict(line.split("=", 1) for line in shown.splitlines() if "=" in line),
            "journal": tail if tail is not None else "left out: it could not be redacted"}


def fetched():
    """Each fleet repository copy's last fetch time: mirrors, references and the officers' checkouts."""
    found = {}
    for pattern in ("repositories/*.git/FETCH_HEAD", "references/*/*/.git/FETCH_HEAD", "references/*/*/FETCH_HEAD",
                    "agents/*/workspace/*/.git/FETCH_HEAD"):
        for path in STATE.glob(pattern):
            found[str(path.parent.relative_to(STATE))] = path.stat().st_mtime
    return found


def cannot_start(journal, officer):
    """The restore's workspace report that officer cannot start (runtime.report_restore), by its exact start:
    "restore: <officer> cannot start: its working directory". None if there is none."""
    own = re.compile(rf"\brestore: {re.escape(officer)} cannot start: its working directory\b")
    return next((line for line in journal.splitlines() if own.search(line)), None)


def warned(journal, officer):
    """The warning, printed once the services have started, that officer's engine is not running: a line after
    cannot_start's with "warning" and the officer's ID as a whole word. A later, unrelated warning naming the same
    officer cannot be told from it, so the line is saved for reading. None if there is none."""
    lines = journal.splitlines()
    first = next((index for index, line in enumerate(lines) if line == cannot_start(journal, officer)), None)
    name = re.compile(rf"(?<![\w-]){re.escape(officer)}(?![\w-])")
    return next((line for line in lines[first + 1:] if re.search(r"\bwarning\b", line) and name.search(line)),
                None) if first is not None else None


def pause_mirrors(paused, wait=900):
    """Stop the mirrors timer if it is active, adding it to paused (to start again) before waiting for a refresh it
    started to end. A timer that is missing or inactive is left alone."""
    if run("systemctl", "is-active", MIRRORS_TIMER, check=False).stdout.strip() != "active":
        return
    paused.append(MIRRORS_TIMER)
    run("systemctl", "stop", MIRRORS_TIMER)
    deadline = time.monotonic() + wait
    while run("systemctl", "is-active", MIRRORS_SERVICE, check=False).stdout.strip() in ("active", "activating",
                                                                                         "deactivating"):
        if time.monotonic() > deadline:
            raise RuntimeError(f"{MIRRORS_SERVICE} did not finish within {wait} s")
        time.sleep(2)


def mise_caches(cfg):
    """The cache folders the installer's mise really uses: root's for the shared tools (runtime.install_toolchains with
    toolchains.root_environment: HOME=/root and no cache setting, so ~/.cache/mise), and each officer's own for its
    per-user tools (toolchains.clean_environment: HOME is the officer's home under /var/lib/subspace-fleet/agents).
    Which tools are per-user also depends on their defaults, so every officer's is listed; a missing one is skipped."""
    officers = [cfg["rearAdmiral"], *cfg.get("captains", [])]
    return [Path("/root/.cache/mise"), *(STATE / "agents" / person["id"] / ".cache/mise" for person in officers)]


def age_mise_lists(caches, days=2, now=None):
    """Make every file in caches days old (times only, never the contents), so that mise, offline, must treat its
    lists of versions as stale. What was aged, and how old the newest file was before."""
    stamp, aged, newest = (now or time.time()) - days * 86400, {}, None
    for cache in caches:
        files = [Path(folder) / name for folder, _, names in os.walk(cache) for name in names]
        for file in files:
            modified = file.lstat().st_mtime
            newest = modified if newest is None else max(newest, modified)
            os.utime(file, (stamp, stamp), follow_symlinks=False)
        if files:
            aged[str(cache)] = len(files)
    if not aged:
        return {"miseLists": "no mise cache: nothing to age"}
    return {"miseLists": {"aged": aged, "files": sum(aged.values()), "ageDays": days,
                          "newestAgeSecondsBefore": round((now or time.time()) - newest)}}


def put_back(path, aside):
    """Put the original, moved to aside, back at path. If the run made path again, that one is kept beside it under a
    name of its own first. What was done."""
    if not aside.exists():
        return "nothing to put back"
    note = "put back"
    if path.exists() or path.is_symlink():
        recreated = path.with_name(f"{path.name}.restore-guest-recreated-{int(time.time())}")
        path.rename(recreated)
        note = f"the run made it again, kept as {recreated.name}; the original put back"
    aside.rename(path)
    return note


GATEWAY = re.compile(r"subspace-fleet-gateway(?:-opencode|-agent-[a-z0-9-]+)?\.service")  # fleet_sections.GATEWAY_UNIT


def process_start(pid):
    """When process pid started, in seconds since the epoch, from /proc (its start in clock ticks since boot)."""
    ticks = int(Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19])
    boot = next(int(line.split()[1]) for line in Path("/proc/stat").read_text().splitlines() if line.startswith("btime"))
    return boot + ticks / os.sysconf("SC_CLK_TCK")


def running_builds():
    """For every gateway unit, the build its running main process uses (the Stargate directory under the installed
    sources in its command line: bun, then the build's entrypoint), its PID and when it started."""
    found = {}
    for unit in sorted(name for name in units() if GATEWAY.fullmatch(name)):
        pid = run("systemctl", "show", unit, "-p", "MainPID", "--value", check=False).stdout.strip()
        if not pid.isdigit() or pid == "0":
            found[unit] = {"pid": None}
            continue
        try:
            argv = Path(f"/proc/{pid}/cmdline").read_bytes().decode(errors="replace").split("\0")
            started = process_start(pid)
        except OSError:
            found[unit] = {"pid": int(pid), "gone": True}
            continue
        builds = sorted({match[1] for arg in argv if (match := re.match(rf"{re.escape(str(APP))}/src/(stargate-[^/]+)/",
                                                                         arg))})
        found[unit] = {"pid": int(pid), "started": started, "build": builds[0] if len(builds) == 1 else builds}
    return found


def generations():
    return {path.name for path in (APP / "src").glob("stargate-*-*") if path.is_dir() and not path.is_symlink()}


# One install.sh run in a transient unit.

def upgrade(*extra, stop_when=None, config=None):
    """One install.sh upgrade from the bootstrap: with config, a private copy of fleet.json, beside which the fleet's
    own secrets are named."""
    inputs = ["--config", INPUTS / "fleet.json"] if config is None else [
        "--config", config, "--secrets", INPUTS / "fleet.secrets.json",
        *(("--secrets-dir", INPUTS / "fleet.secrets") if (INPUTS / "fleet.secrets").is_dir() else ())]
    command = ["/bin/bash", BOOTSTRAP / "subspace-installer/install.sh", "upgrade", *inputs, *extra]
    run("systemctl", "reset-failed", f"{RUN}.service", check=False)
    started = time.time()
    run("systemd-run", f"--unit={RUN}", "--property=RemainAfterExit=yes", "--setenv=HOME=/root",
        "--setenv=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", *command)
    stopped = False
    while True:
        shown = dict(line.split("=", 1) for line in run(
            "systemctl", "show", f"{RUN}.service", "-p", "ActiveState,SubState,ExecMainStatus,ExecMainCode").stdout.splitlines())
        if shown["SubState"] in ("exited", "failed", "dead"):
            break
        if time.time() - started > RUN_SECONDS or (stop_when and not stopped and stop_when()):
            run("systemctl", "stop", f"{RUN}.service", timeout=300)
            stopped = True
        time.sleep(0.5)
    seconds = round(time.time() - started, 1)
    journal = run("journalctl", "-u", f"{RUN}.service", "--no-pager", "-o", "short-iso", f"--since=@{int(started)}",
                  check=False).stdout
    run("systemctl", "stop", f"{RUN}.service", check=False)
    run("systemctl", "reset-failed", f"{RUN}.service", check=False)
    status = None if shown["ExecMainCode"] != "1" else int(shown["ExecMainStatus"])
    return {"exit": status, "stopped": stopped or seconds > RUN_SECONDS, "seconds": seconds,
            "started": started}, journal


# Evidence and verdicts.

def verdict(outcome, journal, healthy):
    """passed, open item (naming it) or failed; only passed is a pass."""
    finished = (outcome["run"]["exit"] == 0 and outcome["after"].get("version") == "A"
                and outcome["after"].get("filesMatch") and healthy)
    if finished:
        return "passed", None
    if outcome["run"]["exit"] == 0:  # It finished but left something wrong: no open item stopped it.
        return "failed", None
    errors = [line for line in journal.lower().splitlines()[-30:]
              if any(word in line for word in ("error", "fail", "timed out", "subspace-fleet:"))]
    item = next((name for word, name in OPEN_ITEMS.items() if any(word in line for line in errors)), None)
    return ("open item", item) if item else ("failed", None)


class Evidence:
    def __init__(self, directory, secrets):
        self.directory, self.secrets, self.report = directory, secrets, {"steps": {}}
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)

    def step(self, name, record, journal=""):
        tail = redact("\n".join(journal.splitlines()[-60:]), self.secrets)
        record["logTail"] = tail if tail is not None else "left out: the fleet's secrets could not be read to redact it"
        self.report["steps"][name] = record
        self.save()

    def save(self):
        path = self.directory / "restore-guest.json"
        path.with_suffix(".new").write_text(json.dumps(self.report, indent=2, default=str))
        path.with_suffix(".new").replace(path)


def snapshot(versions):
    return {"installed": installed(versions), "units": units(), "fetched": fetched()}


def changed(before, after):
    return sorted(key for key in after if after[key] != before.get(key))


class Guest:
    def __init__(self, installer, work, evidence):
        self.installer, self.work, self.evidence = installer, work, evidence
        self.versions, self.payloads, self.baseline, self.stargate_new = {}, {}, {}, None
        self.cfg = json.loads((INPUTS / "fleet.json").read_text())
        self.rear, self.captains = officers(self.cfg)

    def prepare(self, sha):
        b_tree, b_sha = make_b(self.installer, self.work)
        self.payloads = {"A": pack(self.installer, self.work / "pack-a"), "B": pack(b_tree, self.work / "pack-b")}
        self.versions = {name: manifest_of(payload, self.work) for name, payload in self.payloads.items()}
        self.evidence.report.update(installerSha=sha, versionB=b_sha, engineer=(ETC / "engineer.json").exists(),
                                    toolchainByPrefix=prefix_pinned(self.cfg),
                                    officers={"rearAdmiral": self.rear, "captains": self.captains})

    def run_version(self, name, *extra, stop_when=None, config=None):
        publish(self.payloads[name])
        before = snapshot(self.versions)
        outcome, journal = upgrade(*extra, stop_when=stop_when, config=config)
        after = snapshot(self.versions)
        return {"run": outcome, "before": before["installed"], "after": after["installed"], "units": after["units"],
                "refreshed": changed(before["fetched"], after["fetched"])}, journal

    def healthy(self, record, *, besides=()):
        expected = [unit for unit, state in self.baseline.items() if state == "active"]
        record["units"], record["endpoints"], down, record["settleSeconds"] = settle(expected, besides)
        record["notActive"] = {unit: why(unit, record["run"]["started"], self.evidence.secrets) for unit in down}
        if record["endpoints"] is None:
            record["endpointsNote"] = "the Chief Engineer is not installed: only unit states were checked"
        return not down and answering(record["endpoints"])

    def setup(self):
        network("count")
        try:
            record, journal = self.run_version("A")
            record["outbound"] = outbound(record["run"]["started"])
        finally:
            restore_network()
        record["units"], record["endpoints"], down, record["settleSeconds"] = settle()
        record["passed"] = (record["run"]["exit"] == 0 and record["after"].get("filesMatch") is True and not down
                            and answering(record["endpoints"]))
        self.baseline = record["units"]
        self.evidence.step("setup", record, journal)
        if not record["passed"]:
            raise RuntimeError("set-up: the upgrade to A did not finish; no case can run")

    def at_b(self):
        if installed(self.versions).get("version") == "B":
            return {"alreadyB": True}
        record, journal = self.run_version("B")
        record["passed"] = record["run"]["exit"] == 0 and record["after"].get("version") == "B"
        self.evidence.step(f"to-B-{len(self.evidence.report['steps'])}", record, journal)
        if not record["passed"]:
            raise RuntimeError("the normal upgrade to B did not finish")
        return record

    def control(self):
        if installed(self.versions).get("version") != "A":
            record, journal = self.run_version("A")
            self.evidence.step(f"to-A-{len(self.evidence.report['steps'])}", record, journal)
        network("count")
        try:
            record, journal = self.run_version("B")
            record["outbound"] = outbound(record["run"]["started"])
        finally:
            restore_network()
        record["result"] = ("passed" if record["run"]["exit"] == 0 and record["after"].get("version") == "B"
                            and record["after"].get("filesMatch") and record["refreshed"] and self.healthy(record)
                            else "failed")
        return record, journal

    def restore_case(self, mode, damage=None, undo=None, besides=(), *, at_b=True, addresses=(), observe=None,
                     after_run=None, build=None):
        """From B: damage, restore A with --restore, after_run() as soon as the run ends, then read the fleet's
        health and observe(record, journal), all before undo() puts the damage back. after_run() runs again on
        every way out, so it must be idempotent."""
        if at_b:
            self.at_b()
        self.evidence.report["inProgress"] = {"mode": mode, "damage": damage.__qualname__ if damage else None}
        self.evidence.save()
        try:
            note = damage() if damage else None
            network(mode, addresses)
            try:
                record, journal = self.run_version("A", *restore_arguments(self.versions["A"][0], build))
                record["outbound"] = outbound(record["run"]["started"])
            finally:
                restore_network()
                if after_run:
                    after_run()
            record["damage"] = note
            healthy = self.healthy(record, besides=besides)  # Before the damage is put back.
            record["result"], record["openItem"] = verdict(record, journal, healthy)
            if observe:
                observe(record, journal)
        finally:
            if after_run:
                after_run()
            if undo:
                record_undo = undo()
        if undo:
            record["putBack"] = record_undo
        return record, journal

    def mirrors(self):
        """The mirrors of the fleet's configured repositories that are on disk (a private one has none)."""
        return [path for repo in self.cfg.get("repositories", []) if not repo.get("private")
                if (path := STATE / "repositories" / f"{repo['id']}.git").exists()]

    def missing(self, with_mirrors):
        """The captain's working directory moved aside, and with_mirrors the fleet's mirrors too, so nothing can
        clone it again. Health is checked before anything is put back; the original is put back over anything the
        run made, and the captain's engine restarted."""
        captain = self.captains[0]
        directory, unit = working_directory(captain), f"subspace-fleet-engine-{captain}.service"
        moved = [directory, *(self.mirrors() if with_mirrors else ())]
        paused = []

        def damage():
            if with_mirrors:  # Its timer could clone a mirror back before the run takes the installer lock.
                pause_mirrors(paused)
            for path in moved:
                path.rename(path.with_name(path.name + ".restore-guest-aside"))
            return {"officer": captain, "moved": [str(path) for path in moved]}

        def undo():
            notes = {str(path): put_back(path, path.with_name(path.name + ".restore-guest-aside")) for path in moved}
            run("systemctl", "restart", unit, check=False, timeout=300)
            return notes

        def resume():
            while paused:
                run("systemctl", "start", paused.pop(), check=False)

        def observe(record, journal):  # As the restore left it, before the put-back and the restart.
            line, warning = cannot_start(journal, captain), warned(journal, captain)
            crew = [line for line in journal.splitlines() if "restore" in line and "crew member" in line]
            record["damagedOfficer"] = {"unit": unit, "state": record["units"].get(unit), "named": line is not None,
                                        "report": redact(line, self.evidence.secrets) if line else None,
                                        "warned": redact(warning, self.evidence.secrets) if warning else None,
                                        "crewReport": [redact(line, self.evidence.secrets) for line in crew],
                                        "cloned": (directory / ".git").exists(),
                                        **why(unit, record["run"]["started"], self.evidence.secrets)}
            record["othersActive"] = not record["notActive"]

        record, journal = self.restore_case("count", damage, undo, besides=(unit,) if with_mirrors else (),
                                            observe=observe, after_run=resume)
        record["damagedOfficerAfterPutBack"] = units().get(unit)
        return record, journal

    def missing_directory(self):
        record, journal = self.missing(with_mirrors=True)
        officer = record["damagedOfficer"]
        if record["result"] == "passed" and (not officer["named"] or officer["state"] == "active"):
            record["result"] = "failed"
            record["error"] = "the captain was not reported by name and left stopped"
        elif record["result"] == "passed" and not officer["warned"]:
            record["result"] = "failed"
            record["error"] = "the restore did not warn, once the services started, that the captain's engine is not running"
        return record, journal

    def missing_checkout(self):
        directory = working_directory(self.captains[0])
        if not (directory / ".git").exists():
            return {"result": "not applicable", "why": "the captain's sessions start in its workspace folder, not in "
                                                       "a repository checkout"}, ""
        record, journal = self.missing(with_mirrors=False)
        if record["result"] == "passed" and not record["damagedOfficer"]["cloned"]:
            record["result"], record["error"] = "failed", "the checkout was not cloned again"
        return record, journal

    def older_stargate_offline(self):
        """older_stargate with all outbound traffic dropped for the restore only (the upgrade to B fetches S_new).
        mise's lists are not aged: that fault has its own case (offline)."""
        return self.older_stargate("drop")

    def offline(self):
        """All outbound traffic dropped, after mise's cached version lists are made older than it trusts offline."""
        return self.restore_case("drop", lambda: age_mise_lists(mise_caches(self.cfg)))

    def older_stargate(self, mode="count"):
        """A on the guest's own Stargate (S_old), a normal upgrade to B on S_new (a private copy of fleet.json),
        then A restored with S_old's saved build, with the network in mode (network()): the running gateways must
        then use that build."""
        new = self.stargate_new
        old_ref = (self.cfg.get("stargate") or {}).get("ref")
        if not new or not old_ref or new == old_ref:
            raise RuntimeError("older-stargate needs fleet.json to pin stargate.ref, and --stargate-new another commit")
        if installed(self.versions).get("version") != "A":
            record, journal = self.run_version("A")
            self.evidence.step(f"to-A-{len(self.evidence.report['steps'])}", record, journal)
        old, on_a = current_build(), running_builds()
        config = self.work / "fleet-stargate-new.json"
        config.write_text(json.dumps({**self.cfg, "stargate": {**self.cfg["stargate"], "ref": new}}))
        config.chmod(0o600)
        network("count")
        try:
            to_b, journal = self.run_version("B", config=config)
        finally:
            restore_network()
        on_b, kept = running_builds(), (APP / "src" / old["directory"]).is_dir()
        to_b["stargate"] = {"onB": on_b, "oldBuild": old["directory"], "oldBuildKeptOnB": kept}
        self.evidence.step("older-stargate-to-B", to_b, journal)
        if to_b["run"]["exit"] != 0 or any(f"stargate-{new}-" not in str(gateway.get("build")) for gateway in on_b.values()):
            raise RuntimeError("the upgrade to B did not leave every gateway running S_new")
        before, started = generations(), time.time()
        record, journal = self.restore_case(mode, at_b=False, build=old)
        after = running_builds()
        record["stargate"] = {"old": old_ref, "new": new, "oldBuild": old["directory"], "oldBuildKeptOnB": kept,
                              "onA": on_a, "onB": on_b, "afterRestore": after,
                              "newGenerations": sorted(generations() - before),
                              "oldReceiptUnchanged": kept and current_build() == old}
        problems = [unit for unit, gateway in after.items()
                    if gateway.get("build") != old["directory"] or (gateway.get("started") or 0) <= started]
        if not kept:
            record["result"], record["error"] = "failed", "the upgrade to B removed S_old's saved build"
        elif record["result"] == "passed" and (problems or record["stargate"]["newGenerations"]
                                               or not record["stargate"]["oldReceiptUnchanged"]):
            record["result"] = "failed"
            record["error"] = (f"not running S_old's build, started after the restore: {', '.join(problems)}"
                               if problems else "the restore fetched or built a Stargate generation")
        return record, journal

    def checkout(self):
        """The captain's first repository checkout, its Git directory, and a root Git reading it."""
        captain = self.captains[0]
        found = sorted(path.parent for path in (STATE / "agents" / captain / "workspace").glob("*/.git"))
        if not found:
            raise RuntimeError(f"captain {captain} has no repository checkout")
        owner = pwd.getpwuid(found[0].stat().st_uid).pw_name  # As its owner, so .git/config stays the owner's.
        return found[0], ("/usr/sbin/runuser", "-u", owner, "--", "/usr/bin/git", "-C", found[0])

    def changed_origin(self):
        path, git = self.checkout()
        original = run(*git, "remote", "get-url", "origin").stdout.strip()

        def damage():
            run(*git, "remote", "set-url", "origin", "https://example.invalid/changed.git")
            return {"checkout": str(path), "origin": "set to https://example.invalid/changed.git"}

        def undo():
            run(*git, "remote", "set-url", "origin", original)

        return self.restore_case("count", damage, undo)

    def damaged_git(self):
        path, _ = self.checkout()
        head, aside = path / ".git/HEAD", path / ".git/HEAD.restore-guest-aside"

        def damage():
            shutil.copy2(head, aside)
            os.chown(aside, head.stat().st_uid, head.stat().st_gid)
            head.write_text("not a reference\n")
            return {"checkout": str(path), "damage": ".git/HEAD overwritten; the original is kept beside it"}

        def undo():
            if aside.exists():
                os.replace(aside, head)

        return self.restore_case("count", damage, undo)

    def killed(self):
        """A restore stopped once installed files start changing, then run again to the end."""
        self.at_b()
        started = time.time()

        def changing():
            return any(path.stat().st_mtime > started for path in (APP / "lib").iterdir() if path.is_file())

        network("count")
        try:
            first, _ = self.run_version("A", *restore_arguments(self.versions["A"][0]), stop_when=changing)
        finally:
            restore_network()
        record, journal = self.restore_case("count", at_b=False)
        record["interrupted"] = {key: first[key] for key in ("run", "after")}
        if not first["run"]["stopped"]:
            record["result"], record["openItem"] = "failed", None
            record["error"] = "the first restore finished before it could be stopped"
        return record, journal

    def git_host_down(self):
        hosts = git_hosts(self.cfg)
        addresses = sorted({info[4][0] for host in hosts for info in socket.getaddrinfo(host, 443)})
        if not addresses:
            raise RuntimeError("the fleet has no repository host to make unreachable")
        record, journal = self.restore_case("git", addresses=addresses)
        record["gitHosts"] = len(hosts)
        return record, journal

    def case(self, name):
        try:
            record, journal = getattr(self, name.replace("-", "_"))()
        except Exception as error:  # noqa: BLE001 - recorded; the next case still runs.
            text = redact(f"{type(error).__name__}: {error}", self.evidence.secrets)
            record, journal = {"result": "failed", "error": text or type(error).__name__}, ""
        self.evidence.step(name, record, journal)
        return record["result"]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--yes", action="store_true", help="run on this marked disposable VM's fleet")
    parser.add_argument("--installer", type=Path, required=True, help="the clean archive of version A")
    parser.add_argument("--installer-sha", required=True, help="A's full commit SHA")
    parser.add_argument("--cases", default=",".join(FIRST))
    parser.add_argument("--evidence", type=Path, default=Path("/root/restore-guest"))
    parser.add_argument("--keep", action="store_true", help="keep the packed versions and work directory")
    parser.add_argument("--stargate-new", help="older-stargate cases only: the full SHA of the Stargate commit B moves to")
    options = parser.parse_args(argv)
    here = Path(__file__).absolute().parent
    sys.path[:0] = [str(here.parent / "lib"), str(here)]
    cases = options.cases.split(",")
    if not options.yes:
        sys.exit("restore-guest: refusing to run without --yes on a marked disposable VM")
    if unknown := set(cases) - set(CASES):
        sys.exit(f"restore-guest: unknown cases {sorted(unknown)}")
    if any(case.startswith("older-stargate") for case in cases) != bool(options.stargate_new) or (
            options.stargate_new and not re.fullmatch(r"[0-9a-f]{40}", options.stargate_new)):
        sys.exit("restore-guest: --stargate-new FULL_SHA goes with an older-stargate case, and only with it")
    for number in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(number, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))
    work = None
    try:
        if os.geteuid() != 0:
            raise RuntimeError("run it as root")
        installer = options.installer.absolute()
        require_ready(installer, options.installer_sha, here.parents[1])
        lock = hold_setup_lock()  # noqa: F841 - held until exit.
        global SECRETS
        secrets = SECRETS = secret_values(INPUTS / "fleet.json", [INPUTS / "fleet.secrets.json",
                                                                  INPUTS / "fleet.secrets", ETC / "secrets.json"])
        evidence = Evidence(options.evidence, secrets)
        source = here.parents[1] / "SOURCE_COMMIT"
        evidence.report["driverSha"] = source.read_text().strip() if source.is_file() else None
        work = Path(tempfile.mkdtemp(prefix="restore-guest-", dir="/var/tmp"))
        guest = Guest(installer, work, evidence)
        guest.stargate_new = options.stargate_new
        guest.prepare(options.installer_sha)
        guest.setup()
        results = {name: guest.case(name) for name in cases}
    except (Exception, KeyboardInterrupt) as error:
        sys.exit(f"restore-guest: {type(error).__name__}: {error}")
    finally:
        restore_network()
        shutil.rmtree(RESTORE_FILE.parent, ignore_errors=True)
        if work and not options.keep:
            shutil.rmtree(work, ignore_errors=True)
    passed = sum(result == "passed" for result in results.values())
    skipped = sum(result == "not applicable" for result in results.values())
    print(", ".join(f"{name}: {result}" for name, result in results.items()))
    print(f"{passed} of {len(cases) - skipped} cases passed"
          + (f" ({skipped} not applicable)" if skipped else "") + f"; evidence in {options.evidence / 'restore-guest.json'}")
    sys.exit(0 if passed + skipped == len(cases) else 1)


if __name__ == "__main__":
    main()
