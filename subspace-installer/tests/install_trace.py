"""A fixture trace of install.sh and of the workspace refresh, for any installer tree, without touching the host.

install_run(tree, scenario) runs a copy of tree's install.sh whose host paths are moved under a private sandbox and
whose external commands (python3, systemctl, apt, dpkg, git, curl, runuser) are stubs that record each call. The
installer's Python helpers are stubbed too, with the files each one would leave for install.sh, except
install_restore.py, which runs for real against the sandbox (its root is the sandbox, its root account this one). It
returns the exit status, the calls in order and the files left in the sandbox (path, mode and SHA-256), with the
sandbox and scratch paths normalised so two trees can be compared.

workspace_run(tree, scenario) runs tree's workspaces.prepare_workspaces over a sandbox with a fake Git, and returns
every command it ran (Git, runuser and its clone and hook helpers) in order, or the error that stopped it.

python3 tests/install_trace.py TREE... prints both traces for every scenario as JSON, for comparing two trees.
"""

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
PYTHON = sys.executable

# Host paths in install.sh and where the sandbox puts them, longest first.
MOVED = (
    ("export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
     'export PATH="$TRACE_BIN:/usr/bin:/bin"'),
    ("app=/opt/subspace-fleet", 'app="$TRACE_ROOT/opt"'),
    ("etc=/etc/subspace-fleet", 'etc="$TRACE_ROOT/etc"'),
    ("state=/var/lib/subspace-fleet", 'state="$TRACE_ROOT/state"'),
    (". /etc/os-release", '. "$TRACE_ROOT/os-release"'),
    ("/run/lock/subspace-fleet.lock", '"$TRACE_ROOT/lock/subspace-fleet.lock"'),
    ("engineer_rule=/etc/sudoers.d/ss-fleet-engineer", 'engineer_rule="$TRACE_ROOT/sudoers.d/ss-fleet-engineer"'),
    ("/usr/local/bin/subspace-fleetctl", '"$TRACE_ROOT/bin/subspace-fleetctl"'),
    ("/etc/systemd/system", "$TRACE_ROOT/systemd"),
    ("/proc/1/comm", '"$TRACE_ROOT/comm"'),
    ("(( EUID == 0 ))", "true"),
)
STUBS = ("python3", "systemctl", "apt-get", "apt-cache", "dpkg-query", "dpkg", "git", "curl", "runuser", "docker")
UNITS = ("subspace-fleet-proxy.service", "subspace-fleet-engine-alpha.service", "subspace-fleet-gateway.service")
ENGINEER_UNITS = ("subspace-fleet-engineer.service", "subspace-fleet-engineer-survey.service")

# The stub every command name links to: it records argv, then answers as install.sh needs (TRACE_FAIL names a step
# to fail, such as render or register).
STUB = r'''
import json, os, shutil, subprocess, sys
from pathlib import Path
name, args = Path(sys.argv[0]).name, sys.argv[1:]
root, fail = os.environ["TRACE_ROOT"], os.environ.get("TRACE_FAIL", "")
with open(os.environ["TRACE_LOG"], "a") as log:
    log.write(json.dumps([name, *args]) + "\n")
options = [arg for arg in args if not arg.startswith("-") or arg.startswith("--")]
words = [arg for arg in args if arg != "-B"]
script = Path(words[0]).name if name == "python3" and words else name
verb = (words[1] if len(words) > 1 else "") if name == "python3" else (args[0] if args else "")
if name in ("runtime.py", "fleetctl.py"):
    script, verb = name, (args[0] if args else "")
step = verb if script in ("runtime.py", "fleetctl.py") else script
if step == fail or f"{script}:{verb}" == fail:
    sys.exit(1)
def stage_of(arguments, option):
    return Path(arguments[arguments.index(option) + 1])
if script == "install_restore.py":
    # The real check, its root the sandbox and its root account this one.
    code = ("import sys; sys.path.insert(0, sys.argv[1]); import installer_io; from pathlib import Path; import os; "
            "installer_io.ROOT_UID = os.getuid(); installer_io.ROOT_DIRECTORY = Path(sys.argv[2]); "
            "import install_restore\n"
            "def fixture_build(*_):\n"
            "    if os.environ.get('TRACE_REFUSE_BUILD') or (os.environ.get('TRACE_BUILD_GONE_AFTER_LOCK')\n"
            "            and Path(sys.argv[2], 'lock/subspace-fleet.lock').exists()):\n"
            "        raise install_restore.Invalid('The named Stargate build is missing.')\n"
            "install_restore.verify_build = fixture_build\n"
            "install_restore.main(sys.argv[3:])")
    sys.exit(subprocess.run([sys.executable, "-B", "-c", code, str(Path(os.environ["TRACE_TREE"]) / "lib"), root,
                             *words[1:]]).returncode)
if script == "payload.py" and verb == "--snapshot":
    stage = Path(words[2])
    lib = stage / "payload/subspace-installer/lib"
    lib.mkdir(parents=True)
    tree = Path(os.environ["TRACE_TREE"]) / "lib"
    for source in tree.glob("*.py"):
        shutil.copyfile(source, lib / source.name)
    (lib / "releases.tsv").write_text("")
    (stage / "payload.rows").write_text("")
    manifest = subprocess.run([sys.executable, "-B", "-c", "import sys; sys.path.insert(0, sys.argv[1]); "
                               "import payload; sys.stdout.write(payload.manifest_text(payload.read_payload("
                               "payload.PACKAGE, optional=True)))", str(tree)], capture_output=True, text=True,
                              check=True).stdout
    (stage / "installer-payload.sha256").write_text(manifest)
elif script == "engineer_install.py" and verb == "units":
    print("\n".join(os.environ["TRACE_ENGINEER_UNITS"].split()))
elif script == "runtime.py" and verb == "prepare":
    stage = stage_of(args, "--stage")
    (stage / "sources").write_text("remote\n")
    for empty in ("system-packages", "screenshot-packages"):
        (stage / empty).write_text("")
    for staged in ("secrets.json", "extra-secrets.json", "installed-fleet.json", "bun"):
        (stage / staged).write_text(staged + "\n")
    for skip in ("skip-impeccable", "skip-agentsview", "skip-caddy"):
        (stage / skip).touch()
    if os.environ.get("TRACE_ENGINEER"):
        (stage / "engineer-enabled").touch()
elif script == "runtime.py" and verb == "credential-families":
    print("irc-files\nrender-files")
elif script == "runtime.py" and verb == "record-invocations":
    Path(args[-1]).write_text("{}\n")
elif script == "runtime.py" and verb == "publish-stargate" and os.environ.get("TRACE_CHECK_PUBLISH_PENDING"):
    assert (Path(root) / "state/pending").is_file(), "restore restart marker missing before publication"
elif script == "runtime.py" and verb == "commission" and os.environ.get("TRACE_PIN") and args[-1] != "existing":
    Path(args[-1]).touch()  # It pinned a captain: install.sh checks and starts the services again.
elif script == "runtime.py" and verb == "preview-publisher":
    print("subspace-fleet-previews.service")
elif script == "runtime.py" and verb == "render":
    etc, systemd = Path(root) / "etc", Path(root) / "systemd"
    units = os.environ["TRACE_UNITS"].split() + os.environ["TRACE_ENGINEER_UNITS"].split()
    (etc / "units").write_text("".join(unit + "\n" for unit in units))
    for unit in units:
        (systemd / unit).write_text(f"[Unit]\nDescription={unit}\n\n[Install]\nWantedBy=multi-user.target\n")
elif name == "dpkg":
    print("amd64")
elif name == "dpkg-query":
    sys.stdout.write("installed")
elif name == "systemctl" and verb in ("list-units", "list-jobs"):
    pass
elif name == "systemctl" and verb == "show" and "--property=InvocationID" in args:
    # Each unit's invocation, which a start or restart that systemd accepts replaces.
    known = Path(root) / "invocations.json"
    if args[-1] in os.environ.get("TRACE_NO_INVOCATION", "").split():
        print("")  # Not loaded: systemd shows an empty InvocationID.
    else:
        print(json.loads(known.read_text()).get(args[-1], "1") if known.exists() else "1")
elif name == "systemctl" and verb == "is-active":
    # A failed engine waits to restart (Restart=on-failure), which is-active reports as activating.
    state = "activating" if args[-1] in os.environ.get("TRACE_DEAD", "").split() else "active"
    print(state)
    sys.exit(0 if state == "active" else 3)
elif name == "systemctl" and args == ["start", "--", "subspace-fleet-usage-collect.service"]:
    # The first quota reading after an install (TRACE_COLLECT: fail, or hang past install.sh's bound).
    collect = os.environ.get("TRACE_COLLECT", "")
    if collect == "hang":
        import time
        time.sleep(600)
    if collect == "fail":
        print("collector output, never shown", flush=True)
        print("Job for subspace-fleet-usage-collect.service failed.", file=sys.stderr)
        sys.exit(1)
    sys.exit(0)
elif name == "systemctl" and verb in ("start", "restart") and set(args) & set(os.environ.get("TRACE_DEAD",
                                                                                            "").split()):
    sys.exit(1)  # An engine whose working directory is gone: its start fails, and with it the batch.
if name == "systemctl" and {"start", "restart"} & set(args[:2]):
    if "--no-block" in args and os.environ.get("TRACE_REFUSE"):
        # systemd refused the request (each listed ordinal of the run's engine requests, or "all"): nothing was
        # queued, and every unit keeps its invocation.
        count = Path(root) / "engine-requests"
        number = int(count.read_text()) + 1 if count.exists() else 1
        count.write_text(str(number))
        refused = os.environ["TRACE_REFUSE"].split()
        if "all" in refused or str(number) in refused:
            sys.exit(1)
    known = Path(root) / "invocations.json"
    invocations = json.loads(known.read_text()) if known.exists() else {}
    for unit in args[args.index("--") + 1:] if "--" in args else ():
        invocations[unit] = str(int(invocations.get(unit, "1")) + 1)
    known.write_text(json.dumps(invocations))
'''


def normalised(text, root):
    text = text.replace(str(root), "<root>")
    return re.sub(r"<root>/tmp/tmp\.[A-Za-z0-9]+", "<scratch>", text)


def sandbox_script(tree, root):
    script = (Path(tree) / "install.sh").read_text()
    for old, new in MOVED:
        assert old in script, old
        script = script.replace(old, new)
    installer = root / "installer"
    installer.mkdir()
    (installer / "lib").symlink_to(Path(tree).resolve() / "lib")
    (installer / "vm").symlink_to(Path(tree).resolve() / "vm")
    (installer / "install.sh").write_text(script)
    return installer / "install.sh"


SCENARIOS = {
    # name: (arguments, installed before the run, environment)
    "install": (["install", "--config", "<root>/input/fleet.json"], False, {}),
    "upgrade": (["upgrade"], True, {}),
    "upgrade-reapply": (["upgrade", "--reapply"], True, {}),
    "upgrade-engineer": (["upgrade"], True, {"TRACE_ENGINEER": "1"}),
    "upgrade-verify-toolchains": (["upgrade", "--verify-toolchains", "--prune-secrets", "--secrets-dir",
                                   "<root>/input/secrets"], True, {}),
    "upgrade-commission-pins": (["upgrade"], True, {"TRACE_PIN": "1"}),
    # An officer's working directory is gone: its engine fails, and the batch with it, as on main.
    "upgrade-engine-dead": (["upgrade"], True, {"TRACE_DEAD": "subspace-fleet-engine-alpha.service"}),
    "upgrade-render-fails": (["upgrade"], True, {"TRACE_FAIL": "render"}),
    "upgrade-register-fails": (["upgrade"], True, {"TRACE_FAIL": "register"}),
}


def prepared_root(root, installed):
    for name in ("etc", "state", "opt/lib", "lock", "bin", "systemd", "sudoers.d", "tmp", "input/secrets", "stubs"):
        (root / name).mkdir(parents=True, exist_ok=True)
    (root / "os-release").write_text('ID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\n')
    (root / "comm").write_text("systemd\n")
    (root / "input/fleet.json").write_text('{"fixture": "fleet"}\n')
    (root / "input/fleet.secrets.json").write_text('{"fixture": "secrets"}\n')
    if installed:
        (root / "etc/fleet.json").write_text('{"fixture": "installed fleet"}\n')
        (root / "etc/secrets.json").write_text('{"fixture": "installed secrets"}\n')
        (root / "etc/units").write_text("".join(unit + "\n" for unit in UNITS))
    stub = root / "stubs/stub.py"
    stub.write_text(f"#!{PYTHON}\n{STUB}")
    stub.chmod(0o755)
    for name in STUBS:
        (root / "stubs" / name).symlink_to(stub)
    for name in ("runtime.py", "fleetctl.py"):  # Run directly by install.sh from the application directory.
        (root / "opt/lib" / name).symlink_to(stub)


def files(root, manifest=None):
    """(path, mode, SHA-256 or link target) of what the run left, apart from the fixture's own inputs and stubs."""
    left = []
    for top in ("etc", "state", "opt", "bin", "systemd", "sudoers.d", "lock"):
        for path in sorted((root / top).rglob("*")):
            relative = str(path.relative_to(root))
            if path.is_symlink():
                left.append([relative, "link", normalised(os.readlink(path), root)])
            elif path.is_file():
                digest = hashlib.sha256(path.read_bytes()).hexdigest()
                if relative == "opt/lib/installer-payload.sha256" and digest == manifest:
                    digest = "<this tree's payload manifest>"  # Each tree's own, which install.sh publishes.
                left.append([relative, oct(path.stat().st_mode & 0o7777), digest])
            elif path.is_dir():
                left.append([relative, oct(path.stat().st_mode & 0o7777), "directory"])
    return left


def install_run(tree, scenario=None, *, arguments=None, installed=True, environment=None, before=None):
    """{"code", "calls", "files", "stderr", "stdout"} for one run of tree's install.sh; before(root) may add files."""
    if scenario is not None:
        arguments, installed, environment = SCENARIOS[scenario]
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder).resolve() / "root"
        root.mkdir(mode=0o700)
        prepared_root(root, installed)
        if before:
            before(root)
        script = sandbox_script(tree, root)
        return run_installer(tree, root, script, arguments, environment)


def run_installer(tree, root, script, arguments, environment=None):
    """Trace one invocation, keeping the sandbox on disk for any retry."""
    log = root / "trace.log"
    log.unlink(missing_ok=True)
    env = {"PATH": "/usr/bin:/bin", "HOME": str(root), "LANG": "C.UTF-8", "TRACE_ROOT": str(root),
           "TRACE_BIN": str(root / "stubs"), "TRACE_LOG": str(log), "TRACE_TREE": str(Path(tree).resolve()),
           "TRACE_UNITS": " ".join(UNITS), "TRACE_ENGINEER_UNITS": " ".join(ENGINEER_UNITS),
           "TMPDIR": str(root / "tmp"), **(environment or {})}
    argv = [argument.replace("<root>", str(root)) for argument in arguments]
    result = subprocess.run(["bash", str(script), *argv], cwd=root / "input", env=env, capture_output=True,
                            text=True, timeout=120)
    calls = [json.loads(normalised(line, root)) for line in log.read_text().splitlines()] if log.exists() else []
    manifest = hashlib.sha256(subprocess.run(
        [PYTHON, "-B", "-c", "import sys; sys.path.insert(0, sys.argv[1]); import payload; sys.stdout.write("
         "payload.manifest_text(payload.read_payload(payload.PACKAGE, optional=True)))",
         str(Path(tree).resolve() / "lib")], capture_output=True, text=True,
        check=True).stdout.encode()).hexdigest()
    return {"code": result.returncode, "calls": calls, "files": files(root, manifest),
            "stdout": normalised(result.stdout, root), "stderr": normalised(result.stderr, root)}


# The workspace refresh, in a child so each tree's own workspaces module is imported. The fake Git keeps each
# checkout's origin, makes what a clone or worktree add makes, and fails a fetch when FAIL names one.
WORKSPACE_CHILD = r'''
import json, subprocess, sys
from pathlib import Path
lib, root, scenario = sys.argv[1], Path(sys.argv[2]), json.loads(sys.argv[3])
sys.path.insert(0, lib)
import workspaces
calls, origins = [], {}
def answer(argv, **kwargs):
    calls.append([str(arg).replace(str(root), "<root>").replace(lib, "<lib>") for arg in argv])
    command = [str(arg) for arg in argv]
    if command[:2] in (["/usr/sbin/runuser", "-u"], ["runuser", "-u"]):
        command = command[4:]
    if command[:1] == ["/usr/bin/timeout"]:  # A restore's time limit (workspaces.limited).
        command = command[3:]
    out = ""
    # A fault the scenario plants: [step, path], the step a Git subcommand, clone (from that source) or hook (in
    # that Git directory), as a damaged checkout or mirror makes it fail.
    for step, path in scenario.get("faults", ()):
        path = path.replace("<root>", str(root))
        if command[:1] == ["/usr/bin/python3"]:
            hit = command[2] == step and command[3] == path
        else:
            hit = command[1:3] == ["-C", path] and step in command[3:]
        if hit:
            raise subprocess.CalledProcessError(128, argv)
    if command[:1] == ["/usr/bin/python3"] and command[2] == "clone":
        source, dest = command[3], Path(command[4])
        dest.mkdir(parents=True)
        origins[str(dest)] = source
    elif command[:1] == ["/usr/bin/python3"]:
        pass
    elif command[0] == "/usr/bin/git":
        git = command[1:]
        where = None
        if git[:1] == ["-C"]:
            where, git = git[1], git[2:]
            git = [arg for arg in git if arg not in ("-c", "gc.auto=0", "maintenance.auto=false")]
        if "fetch" in git and scenario.get("fail") == "fetch":
            raise subprocess.CalledProcessError(128, argv)
        if git[:3] == ["remote", "get-url", "origin"]:
            out = origins.get(where) or scenario["origins"].get(where.replace(str(root), "<root>"), "")
        elif git[:3] == ["remote", "set-url", "origin"]:
            origins[where] = git[3]
        elif git[:2] == ["ls-remote", "--symref"]:
            out = "ref: refs/heads/main\tHEAD\nabc\tHEAD"
        elif git[:1] == ["rev-parse"] and "--git-common-dir" in git:
            out = str(Path(where).parents[2] / "workspace" / Path(where).name / ".git") \
                if "/worktrees/" in where else str(Path(where) / ".git")
            out = scenario.get("common", {}).get(where.replace(str(root), "<root>"), out)
        elif git[:1] == ["rev-parse"]:
            out = {"HEAD": "1" * 40, "FETCH_HEAD": scenario.get("fetched", "1" * 40)}[git[1]]
        elif git[:3] == ["worktree", "list", "--porcelain"]:
            out = "\n\n".join(f"worktree {path}" for path in [where, *scenario.get("worktrees", {}).get(
                where.replace(str(root), "<root>"), [])]).replace("<root>", str(root))
        elif git[:2] == ["branch", "--list"]:
            out = git[2] if scenario.get("branches") else ""
        elif git[:2] == ["worktree", "add"]:
            Path(git[5] if git[3] == "-b" else git[3]).mkdir(parents=True, exist_ok=True)
        elif git[:3] == ["config", "--global", "--get-all"]:
            out = ""
    return subprocess.CompletedProcess(argv, 0, stdout=out + "\n" if kwargs.get("text") or kwargs.get(
        "capture_output") else None, stderr="")
workspaces.subprocess.run = answer
people = [{"id": "rear", "role": "rear_admiral"},
          {"id": "alpha", "role": "captain", "crew": [{"id": "alpha-1", "branch": "crew/alpha-1"},
                                                      {"id": "alpha-2", "branch": "crew/alpha-2"}]},
          {"id": "beta", "role": "captain", "crew": []}]
homes = {"rear": root / "agents/rear", "alpha": root / "agents/alpha", "beta": root / "agents/beta"}
repos = {"public": {"url": "https://example.com/public.git", "private": False},
         "private": {"url": "https://example.com/private.git", "private": True}}
offline = [] if scenario.get("offline") else None
error = None
try:
    workspaces.prepare_workspaces(repos, people, homes, root / "repositories", "ss-fleet-repos",
                                  root / "references/rear", root / "lib/github_app.py",
                                  **({"offline": offline} if offline is not None else {}))
except Exception as failure:
    error = type(failure).__name__
    if "TRACE_DEBUG" in __import__("os").environ:
        raise
print(json.dumps({"calls": calls, "error": error, "missing": offline}))
'''

WORKSPACES = {
    # name: (paths on disk before the run, scenario)
    "fresh": ((), {}),
    "existing": (("repositories/public.git", "references/rear/public", "references/rear/private",
                  "agents/alpha/workspace/public", "agents/alpha/workspace/private",
                  "agents/alpha/worktrees/alpha-1/public", "agents/alpha/worktrees/alpha-1/private",
                  "agents/alpha/worktrees/alpha-2/public", "agents/alpha/worktrees/alpha-2/private",
                  "agents/beta/workspace/public", "agents/beta/workspace/private"),
                 {"fetched": "2" * 40, "branches": True}),
    "fetch-fails": (("repositories/public.git",), {"fail": "fetch"}),
}
ORIGINS = {
    "<root>/repositories/public.git": "https://example.com/public.git",
    "<root>/references/rear/public": "<root>/repositories/public.git",
    "<root>/references/rear/private": "https://example.com/private.git",
    "<root>/agents/alpha/workspace/public": "https://example.com/public.git",
    "<root>/agents/alpha/workspace/private": "https://example.com/private.git",
    "<root>/agents/beta/workspace/public": "https://example.com/public.git",
    "<root>/agents/beta/workspace/private": "https://example.com/private.git",
}


def workspace_run(tree, scenario=None, *, present=(), settings=None):
    if scenario is not None:
        present, settings = WORKSPACES[scenario]
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder).resolve()
        for path in present:
            (root / path).mkdir(parents=True)
        wire = {"origins": {key: value for key, value in ORIGINS.items()}, **(settings or {})}
        wire["origins"] = {key: value.replace("<root>", str(root)) for key, value in wire["origins"].items()}
        worktrees = {"<root>/agents/alpha/workspace/" + repo: [
            f"<root>/agents/alpha/worktrees/{crew}/{repo}" for crew in ("alpha-1", "alpha-2")
            if (root / "agents/alpha/worktrees" / crew / repo).exists()
            and f"agents/alpha/worktrees/{crew}/{repo}" not in (settings or {}).get("unregistered", ())]
            for repo in ("public", "private")}
        wire.setdefault("worktrees", worktrees)
        child = subprocess.run([PYTHON, "-B", "-c", WORKSPACE_CHILD, str(Path(tree).resolve() / "lib"), str(root),
                                json.dumps(wire)], capture_output=True, text=True, timeout=60, check=True)
        result = json.loads(child.stdout)
        result["left"] = sorted(str(path.relative_to(root)) for path in root.rglob("*") if path.is_dir())
        return result


def main(trees):
    out = {}
    for tree in trees:
        out[tree] = {"install": {name: install_run(tree, name) for name in SCENARIOS},
                     "workspaces": {name: workspace_run(tree, name) for name in WORKSPACES}}
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main(sys.argv[1:])
