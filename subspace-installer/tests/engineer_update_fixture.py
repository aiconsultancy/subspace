"""Local repositories and fakes for the update preparation tests: fictional upstream releases, a private deployment
repository, an AICD-style fork, LocalForge, FakeDecisionsAPI and a scripted model. Everything is local: file://
remotes, a loopback HTTP server and a stub opencode, with fictional organisations and example.com people."""

from contextlib import contextmanager, suppress
from base64 import urlsafe_b64decode
from email.message import Message
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
import json
import os
from pathlib import Path
import re
import selectors
import signal
import subprocess
import sys
import tempfile
import threading
import time
from types import MappingProxyType
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, unquote, urlencode, urlsplit
from urllib.response import addinfourl

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_inventory_fixture import GIT_ENV, MAIN, Host, git, url  # noqa: E402
from engineer_checks import Check, CheckReceipt, _Log, read_checks  # noqa: E402
from engineer_forge import Forge, ForgeError  # noqa: E402
from engineer_git import run  # noqa: E402
from engineer_systemd import Outcome  # noqa: E402

TAG_PATTERN = "subspace-desktop-v*"
CHECKS = ".subspace/engineer-checks.json"
RUNTIME = "subspace-installer/lib/runtime.py"
TEMPLATE_HELPER = "deployment-repo/template/scripts/new-helper.sh"
UPDATE_PINS = Path(__file__).resolve().parents[2] / "deployment-repo/template/scripts/update-pins.py"


def tag(version):
    """The Subspace release tag for version."""
    return TAG_PATTERN.replace("*", version)


def runtime_source(stargate, timeout=30, auth=("password", "certificate")):
    """A fixture installer runtime.py: the Stargate pair it recommends, and a validate() with real runtime.py's
    signature whose effective settings show the exampleTimeout default and the irc.auth values it accepts."""
    release, ref = stargate
    return f'''"""Fixture installer runtime: the recommended Stargate pair and effective settings."""

ENGINEER_INTERFACE = ("effective-config --installed", "plan --installed", "plan --offline")
STARGATE_RELEASE = "{release}"
STARGATE_REF = "{ref}"
DEFAULTS = {{"stargate": {{"exampleTimeout": {timeout}}}, "irc": {{"auth": "{auth[0]}"}}}}
AUTH = {tuple(auth)!r}


class Invalid(ValueError):
    pass


def validate(config, credentials, check_files=True, installed=None, checkout_rows=None):
    effective = {{section: {{**values, **config.get(section, {{}})}} for section, values in DEFAULTS.items()}}
    if effective["irc"]["auth"] not in AUTH:
        raise Invalid("irc.auth must be one of " + ", ".join(AUTH))
    if effective["irc"]["auth"] == "certificate" and not effective["irc"].get("certificateBundle"):
        raise Invalid("irc.auth certificate needs irc.certificateBundle")
    return effective
'''


def load_runtime(remote, commit):
    """The fixture runtime.py at commit as a namespace, for tests that compare effective settings."""
    namespace = {}
    exec(compile(git("show", f"{commit}:{RUNTIME}", cwd=remote), f"{commit[:12]}:{RUNTIME}", "exec"), namespace)
    return namespace


CHECK_DRAIN_SECONDS = 5
# systemd-run --wait exits EXIT_FAILURE when RuntimeMaxSec stops the unit.
RUNTIME_MAX_EXIT = 1
VERIFY_SECONDS = 2  # Leave time for the Decisions client's HTTP round trip (10 seconds in production).


def leader_exited(pid):
    """Observe without reaping: the PID stays reserved until the group has been killed."""
    return os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None


def run_check_locally(check: Check, cwd: Path) -> CheckReceipt:
    """Run fixture checks whose helpers stay in the leader's process group.

    Escaped descendants are outside this fixture's contract. A drained pipe proves only EOF, not containment.
    """
    log = _Log()
    with tempfile.TemporaryDirectory(prefix="engineer-check-") as home:
        outcome = run_transient_locally(check, cwd, home, capture=log.append)
    return CheckReceipt.of(check.name, outcome, tail=log.text(), sha256=log.digest.hexdigest())


def run_transient_locally(check, cwd, home, *, capture):
    started = time.monotonic()
    try:
        child = subprocess.Popen(check.run, cwd=cwd, start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                 stderr=subprocess.STDOUT, env={"PATH": os.environ["PATH"], "HOME": home,
                                                                "TMPDIR": home, "LANG": "C.UTF-8",
                                                                "GIT_CONFIG_NOSYSTEM": "1"})
    except OSError:
        return Outcome("launchFailed", None, time.monotonic() - started)

    with child.stdout as pipe, selectors.DefaultSelector() as selector:
        def drain(wait):
            if selector.select(wait):
                chunk = os.read(pipe.fileno(), 8192)
                if not chunk:
                    selector.unregister(pipe)
                capture(chunk)

        deadline = started + check.timeout_seconds
        exited = False
        try:
            selector.register(pipe, selectors.EVENT_READ)
            while not (exited := leader_exited(child.pid)):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                drain(min(remaining, 0.05))
        finally:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            deadline = time.monotonic() + CHECK_DRAIN_SECONDS
            while selector.get_map() and (remaining := deadline - time.monotonic()) > 0:
                drain(remaining)
            try:
                code = child.wait(timeout=max(0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                raise RuntimeError(f"Incomplete local check cleanup: {check.name} did not exit") from None
            if selector.get_map():
                raise RuntimeError(f"Incomplete local check cleanup: {check.name} left its output pipe open")
    return Outcome("exited", code if exited else RUNTIME_MAX_EXIT, time.monotonic() - started)


def run_checks(directory):
    directory = Path(directory)
    return [run_check_locally(check, directory).wire() for check in read_checks(directory)]


def passed(results):
    return bool(results) and all(result["exitCode"] == 0 for result in results)


def checks_file(*checks, timeout=60):
    """A .subspace/engineer-checks.json naming (name, argv) checks, offline, each stopped after timeout seconds."""
    return json.dumps({"checks": [{"name": name, "run": list(run), "timeoutSeconds": timeout, "network": False}
                                  for name, run in checks]}, indent=2) + "\n"


# The upstream application the fork overrides: a request handler and its access rules.
RULES = '''"""Who may make a request."""

BLOCKED_ROLES = {"banned"}


def authorise(request):
    return request.get("role") not in BLOCKED_ROLES
'''
REQUEST = '''"""Request handling."""

from policy import rules


def handle(request):
    return 200 if rules.authorise(request) else 403
'''
TEST_PATH = "import sys\nfrom pathlib import Path\n\nsys.path.insert(0, str(Path(__file__).resolve().parents[1]))\n"
UPSTREAM_TEST = TEST_PATH + '''import api  # noqa: E402

assert api.handle({"role": "banned"}) == 403
assert api.handle({"role": "member"}) == 200
'''
# example-org's local override, the fork's own test and its checks.
LOCAL_RULES = '''"""Who may make a request."""

BLOCKED_ROLES = {"banned"}


def authorise(request):
    if request.get("path", "").startswith("/admin"):
        return request.get("role") == "admin"  # example-org: only administrators reach /admin
    return request.get("role") not in BLOCKED_ROLES
'''
LOCAL_TEST = TEST_PATH + '''import api  # noqa: E402

assert api.handle({"path": "/admin", "role": "member"}) == 403, "example-org's /admin rule"
assert api.handle({"path": "/admin", "role": "admin"}) == 200
assert api.handle({"path": "/", "role": "banned"}) == 403
'''
# Upstream's conflicting release edits the line the local rule sits on: a suspended member is refused everywhere,
# so its test refuses a suspended administrator too, which the local /admin rule would otherwise let in.
CONFLICTING_RULES = '''"""Who may make a request."""

BLOCKED_ROLES = {"banned"}


def authorise(request):
    return request.get("role") not in BLOCKED_ROLES and not request.get("suspended")
'''
CONFLICTING_TEST = UPSTREAM_TEST + (
    'assert api.handle({"role": "member", "suspended": True}) == 403\n'
    'assert api.handle({"path": "/admin", "role": "admin", "suspended": True}) == 403\n')
# The scripted model's resolution: both upstream's change and the local rule, a suspended administrator included.
RESOLUTION = {"policy/rules.py": '''"""Who may make a request."""

BLOCKED_ROLES = {"banned"}


def authorise(request):
    if request.get("suspended"):
        return False
    if request.get("path", "").startswith("/admin"):
        return request.get("role") == "admin"  # example-org: only administrators reach /admin
    return request.get("role") not in BLOCKED_ROLES
'''}
# Upstream's breaking release moves handling to api/route.py, checking the roles inline: Git merges it cleanly, but
# nothing calls the local rule any more.
ROUTE = '''"""Request handling: routing and the built-in access rules."""

from policy.rules import BLOCKED_ROLES


def handle(request):
    return 403 if request.get("role") in BLOCKED_ROLES else 200
'''
# The scripted model's port: route.py through the local rule again.
PORT = {"api/route.py": '''"""Request handling: routing and the access rules."""

from policy import rules


def handle(request):
    return 200 if rules.authorise(request) else 403
'''}
# Model systemd's ambient egress proxy for the loopback Decisions API, using both spellings urllib accepts.
AMBIENT_PROXY = {
    "http_proxy": "http://proxy.invalid:3128", "HTTP_PROXY": "http://proxy.invalid:3128",
    "https_proxy": "http://proxy.invalid:3128", "HTTPS_PROXY": "http://proxy.invalid:3128",
    "all_proxy": "http://proxy.invalid:3128", "ALL_PROXY": "http://proxy.invalid:3128",
    "no_proxy": "127.0.0.1,localhost", "NO_PROXY": "127.0.0.1,localhost",
}
# The deployment repository's own kit check: every helper in scripts/ is in its file list.
KIT_FILES = "update-pins.py\ncheck-kit.py\n"
CHECK_KIT = '''import sys
from pathlib import Path

scripts = Path(__file__).resolve().parent
listed = set(scripts.joinpath("kit-files.txt").read_text().split())
missing = sorted(p.name for p in scripts.iterdir() if p.is_file() and p.name != "kit-files.txt" and p.name not in listed)
sys.exit(f"helpers missing from scripts/kit-files.txt: {', '.join(missing)}" if missing else 0)
'''
# The scripted model's fix once the template helper is synced in.
KIT_FIX = {"scripts/kit-files.txt": KIT_FILES + "new-helper.sh\n"}


class UpdateFixture(Host):
    """The inventory host's upstream Subspace and Stargate with releases, an AICD-style example-org fork of
    Subspace at v1.0.0 with a local override, and builders for each later release a test needs. The installed pair is
    (v1.0.0, v0.1.0); each builder publishes the next release as a fresh fixture needs it."""

    def __init__(self, root):
        super().__init__(root)
        self.st1 = self.commit(self.stargate_oss, MAIN, "one\n")
        self.st2 = self.commit(self.stargate_oss, MAIN, "two\n")
        self.stargate = {"v0.1.0": self.st1, "v0.2.0": self.st2}
        for name, commit in self.stargate.items():
            git("tag", "-a", "-m", f"Stargate {name}", name, commit, cwd=self.stargate_oss)
        self.runtime = {"stargate": ("v0.1.0", self.st1)}
        self.releases = {}
        # As Subspace does, every commit has the local IRC project's manifest.
        self.release("1.0.0", {"subspace-irc/compose.yaml": "services: {}\n",
                               "subspace-installer/install.sh": "#!/bin/sh\necho 1.0.0\n", "policy/rules.py": RULES,
                               "api/__init__.py": "from api.request import handle  # noqa: F401\n",
                               "api/request.py": REQUEST, "tests/upstream_test.py": UPSTREAM_TEST})
        self.base = self.releases["1.0.0"]
        self.fork, self.private = self.fork_repository(self.subspace_oss, "example-org/subspace.git", self.base, {
            "policy/rules.py": LOCAL_RULES, "tests/local_rule_test.py": LOCAL_TEST,
            CHECKS: checks_file(("local-rule", ("python3", "-B", "tests/local_rule_test.py")),
                                ("upstream", ("python3", "-B", "tests/upstream_test.py")))},
            "feat: example-org administrator rule")

    def release(self, version, files=None, *, recut=False, **runtime):
        """Publish Subspace version: files and any runtime_source change (stargate, timeout, auth) in one commit on
        upstream main, tagged with an annotated release tag. A re-cut forces the existing tag onto the new commit;
        the old commit stays in history. Returns the commit."""
        files = dict(files or {})
        if runtime or not self.releases:
            self.runtime.update(runtime)
            files[RUNTIME] = runtime_source(**self.runtime)
        what = "re-cut" if recut else "release"
        commit = self.commit_files(self.subspace_oss, files, f"{what} {version}")
        git("tag", *(("-f",) if recut else ()), "-a", "-m", f"Subspace {version}{' (re-cut)' if recut else ''}",
            tag(version), commit, cwd=self.subspace_oss)
        self.releases[version] = commit
        return commit

    def move_tag(self, version, files=None):
        """Re-cut a published release (release with recut): only the tag moves."""
        return self.release(version, files or {"README.md": f"Subspace {version}, re-cut\n"}, recut=True)

    def clean_release(self):
        """A skipped v1.0.1 (documentation only), then v1.1.0, which recommends Stargate v0.2.0: the range from v1.0.0
        changes one installer file and adds one deployment template helper. Returns the v1.1.0 commit."""
        self.release("1.0.1", {"README.md": "Subspace 1.0.1\n"})
        return self.release("1.1.0", {TEMPLATE_HELPER: "#!/bin/sh\necho helper\n"}, stargate=("v0.2.0", self.st2))

    def conflicting_release(self):
        """v1.1.0 edits the line example-org's local rule sits on: merging it into the fork conflicts."""
        return self.release("1.1.0", {"policy/rules.py": CONFLICTING_RULES, "tests/upstream_test.py": CONFLICTING_TEST})

    def breaking_release(self):
        """v1.1.0 moves request handling from api/request.py to api/route.py, checking roles inline: it merges into
        the fork cleanly and upstream's test passes, but the fork's test fails."""
        return self.release("1.1.0", {"api/request.py": None, "api/route.py": ROUTE,
                                      "api/__init__.py": "from api.route import handle  # noqa: F401\n"})

    def newer_release(self):
        """v1.2.0, published after a v1.1.0 integration: it must not retarget that plan."""
        return self.release("1.2.0", {"README.md": "Subspace 1.2.0\n"})

    def default_change_release(self):
        """v1.1.0 changes the exampleTimeout default from 30 to 10, and still accepts an explicit 30."""
        return self.release("1.1.0", stargate=("v0.2.0", self.st2), timeout=10)

    def incompatible_release(self):
        """v1.1.0 rejects irc.auth "password". Two genuine choices remain: certificate authentication (with a bundle)
        at v1.1.0, or keeping the current release."""
        return self.release("1.1.0", stargate=("v0.2.0", self.st2), auth=("certificate",))

    def fleet_deployment(self, inputs=None):
        """example-org/fleet-deployment.git: pins.json pinning Subspace v1.0.0 and Stargate v0.1.0 by tag and commit
        as the deployment template does, the template's real update-pins.py, the installation's fleet/ inputs and a kit
        check. Returns the bare remote."""
        self.deployment_remote = self.remote("example-org/fleet-deployment.git")
        pins = {"subspace": {"repository": "oss/subspace", "tag_pattern": TAG_PATTERN, "release": tag("1.0.0"),
                             "commit": self.base},
                "stargate": {"repository": "oss/stargate", "tag_pattern": "v*", "release": "v0.1.0",
                             "commit": self.st1}}
        self.commit_files(self.deployment_remote, {
            "pins.json": json.dumps(pins, indent=2) + "\n", "scripts/update-pins.py": UPDATE_PINS.read_text(),
            "scripts/kit-files.txt": KIT_FILES, "scripts/check-kit.py": CHECK_KIT,
            "fleet/fleet.json": json.dumps({"irc": {"auth": "password"}} if inputs is None else inputs, indent=2)
            + "\n",
            CHECKS: checks_file(("kit", ("python3", "-B", "scripts/check-kit.py")))},
            "chore: scaffold the example-org deployment")
        return self.deployment_remote

    def stargate_fork(self):
        """example-org/stargate.git, a fork of upstream Stargate with a commit only it has (the mixed pin variant)."""
        return self.fork_repository(self.stargate_oss, "example-org/stargate.git", self.st2,
                                    {"example-org.txt": "example-org Stargate patch\n"},
                                    "feat: example-org gateway patch")

    def update_pins_env(self):
        """update-pins.py's per-repository URL overrides, pointing at the fixture's upstream remotes."""
        return {**GIT_ENV, "UPDATE_PINS_URL_SUBSPACE": url(self.subspace_oss),
                "UPDATE_PINS_URL_STARGATE": url(self.stargate_oss)}


class Conflict(Exception):
    """LocalForge could not merge a pull request."""


class ResponseLost(Exception):
    """The forge applied a write but its response was lost."""


class LocalForge:
    """A forge over local bare repositories with a JSON pull request store. Like a protected forge, each repository
    refuses every non-fast-forward and every branch deletion, whoever pushes, and records every update it accepts
    in the Git reflog, its own merges included. It finds a pull request by head branch, runs a pull request's checks as CI and
    merges by merge commit or squash. With lose_next_create, the next create succeeds and then raises ResponseLost,
    as a lost HTTPS response would."""

    def __init__(self, root, repositories):
        self.root, self._repositories = Path(root), {}
        self.repositories = MappingProxyType(self._repositories)
        self.store = self.root / "forge.json"
        self.root.mkdir(parents=True, exist_ok=True)
        self.lose_next_create = False
        for repo, path in repositories.items():
            self.add(repo, path)
        if not self.store.exists():
            self.save({"pulls": []})

    def load(self):
        return json.loads(self.store.read_text())

    def save(self, state):
        self.store.write_text(json.dumps({"pulls": state["pulls"]}, indent=2))

    def add(self, repo, path):
        """Apply receive policy before exposing the repository for publication."""
        if repo in self.repositories:
            raise ValueError(f"{repo} is already registered")
        for key in ("receive.denyNonFastForwards", "receive.denyDeletes", "core.logAllRefUpdates"):
            git("config", key, "true", cwd=path)
        self._repositories[repo] = path

    def pushed_heads(self, repo, branch):
        """Accepted ref changes, newest first. The bare repository itself records them, not the caller."""
        return git("reflog", "show", "--format=%H", f"refs/heads/{branch}", cwd=self.repositories[repo]).splitlines()

    def ref(self, repo, branch):
        listed = git("ls-remote", str(self.repositories[repo]), f"refs/heads/{branch}")
        return listed.split()[0] if listed else None

    def push(self, work, repo, branch):
        """Push work's HEAD to repo's branch; the repository refuses a non-fast-forward, which is not recorded."""
        git("push", "--quiet", str(self.repositories[repo]), f"HEAD:refs/heads/{branch}", cwd=work)
        return git("rev-parse", "HEAD", cwd=work)

    def pulls(self, repo=None):
        return [pull for pull in self.load()["pulls"] if repo in (None, pull["repo"])]

    def find(self, repo, head):
        """The open or merged pull request from head, or None."""
        return next((pull for pull in self.pulls(repo) if pull["head"] == head and pull["state"] != "closed"), None)

    def create(self, repo, head, base, title, body):
        if self.find(repo, head):
            raise ValueError(f"a pull request already exists for {head}")
        if not self.ref(repo, head):
            raise ValueError(f"{repo} has no branch {head}")
        state = self.load()
        pull = {"repo": repo, "number": len(state["pulls"]) + 1, "head": head, "base": base, "title": title,
                "body": body, "state": "open", "ci": [], "merge_commit_sha": None, "tested_head": self.ref(repo, head)}
        state["pulls"].append(pull)
        self.save(state)
        if self.lose_next_create:
            self.lose_next_create = False
            raise ResponseLost(f"created #{pull['number']}, response lost")
        return pull

    def update(self, repo, number, **fields):
        state = self.load()
        pull = next(pull for pull in state["pulls"] if pull["repo"] == repo and pull["number"] == number)
        pull.update(fields)
        self.save(state)
        return pull

    @contextmanager
    def worktree(self, repo, branch):
        with tempfile.TemporaryDirectory(dir=self.root) as work:
            git("clone", "--quiet", "--branch", branch, str(self.repositories[repo]), work)
            yield work

    def commits(self, repo, number):
        """The pull request's commits, oldest first."""
        pull = self.find_number(repo, number)
        with self.worktree(repo, pull["head"]) as work:
            return git("rev-list", "--reverse", f"origin/{pull['base']}..HEAD", cwd=work).split()

    def find_number(self, repo, number):
        return next(pull for pull in self.pulls(repo) if pull["number"] == number)

    def run_ci(self, repo, number):
        """Run the head's .subspace/engineer-checks.json and record {"head", "conclusion", "checks"}."""
        pull = self.find_number(repo, number)
        with self.worktree(repo, pull["head"]) as work:
            run = {"head": git("rev-parse", "HEAD", cwd=work), "checks": run_checks(work)}
        run["conclusion"] = "success" if passed(run["checks"]) else "failure"
        self.update(repo, number, ci=[*pull["ci"], run])
        return run

    def merge(self, repo, number, method="merge", message=None, *, omit=()):
        """Merge the pull request into its base with a merge commit or a squash (squash_message, unless message
        replaces it). Returns the merged commit."""
        pull = self.find_number(repo, number)
        if pull["state"] != "open":
            raise ValueError(f"#{number} is {pull['state']}")
        if method not in ("merge", "squash"):
            raise ValueError(f"no merge method {method}")
        with self.worktree(repo, pull["base"]) as work:
            git("fetch", "--quiet", "origin", pull["head"], cwd=work)
            if method == "merge":
                self.git_merge(work, "--no-ff", "-m", f"Merge pull request #{number} from {pull['head']}\n\n{pull['title']}")
            else:
                squashed = message or squash_message(work, f"{pull['title']} (#{number})")
                self.git_merge(work, "--squash")
                if omit:
                    git("rm", "--quiet", "-f", "--", *omit, cwd=work)
                git("commit", "--quiet", "-m", squashed, cwd=work)
            git("push", "--quiet", "origin", f"HEAD:{pull['base']}", cwd=work)
            merged = git("rev-parse", "HEAD", cwd=work)
        self.update(repo, number, state="merged", merge_commit_sha=merged, method=method)
        return merged

    @staticmethod
    def git_merge(work, *how):
        done = subprocess.run(["git", "merge", "--quiet", *how, "FETCH_HEAD"], cwd=work, env=GIT_ENV,
                              capture_output=True, text=True)
        if done.returncode:
            raise Conflict(done.stdout + done.stderr)


def squash_message(work, title):
    """List the original commit messages without promoting a body trailer into a terminal claim."""
    commits = git("rev-list", "--reverse", "HEAD..FETCH_HEAD", cwd=work).split()
    return "\n\n".join([title, *("* " + git("log", "-1", "--format=%B", commit, cwd=work) for commit in commits)])


class LocalTransport(Forge):
    """Use the real Forge signature, publication and Git args against a bare fixture remote."""

    def __init__(self, local, repo, *, token="fixture"):
        super().__init__("example-org/subspace", token, opener=self.open)
        self.local, self.repo = local, repo
        self.fail_status = False
        self.numbered_missing = False
        self.lose_lookup = False
        self.default_name = "main"
        self.requests = []

    def _pull(self, row):
        return {**row, "state": "open" if row["state"] == "open" else "closed", "merged": row["state"] == "merged",
                **{end: {"ref": row[end], "sha": self.local.ref(self.repo, row[end]) or
                         (row["tested_head"] if end == "head" else None),
                         "repo": {"full_name": self.repository}} for end in ("head", "base")}}

    def open(self, request, *, timeout):
        parts = urlsplit(request.full_url)
        assert parts.netloc == "api.github.com" and request.get_header("Authorization") == "Bearer fixture"
        path = parts.path.removeprefix(f"/repos/{self.repository}")
        method = request.get_method()
        self.requests.append((method, path))
        query = {key: items[0] for key, items in parse_qs(parts.query).items()}
        try:
            value = self.reply(method, path, query=query, data=json.loads(request.data) if request.data else None)
        except ResponseLost:
            self.lose_lookup = True
            raise URLError("fixture lost create response") from None
        except FileNotFoundError:
            raise HTTPError(request.full_url, 404, "fixture branch absent", None, None) from None
        return BytesIO(json.dumps(value).encode())

    def reply(self, method, path, *, query=None, data=None):
        if path == "":
            return {"default_branch": self.default_name, "full_name": self.repository, "id": 101}
        if path.startswith("/git/ref/heads/"):
            branch = unquote(path.rsplit("/", 1)[-1])
            sha = self.local.ref(self.repo, branch)
            if sha is None:
                raise FileNotFoundError(branch)
            return {"ref": f"refs/heads/{branch}", "object": {"sha": sha, "type": "commit"}}
        if path == "/pulls" and method == "GET":
            if self.lose_lookup:
                self.lose_lookup = False
                raise URLError("fixture lost the reconciliation lookup")
            branch = query["head"].split(":", 1)[1]
            return [self._pull(row) for row in self.local.pulls(self.repo) if row["head"] == branch]
        if path == "/pulls" and method == "POST":
            return self._pull(self.local.create(self.repo, **data))
        if path.startswith("/pulls/"):
            if self.numbered_missing:
                raise FileNotFoundError(path)
            if self.fail_status:
                raise ForgeError("Fixture forge status unavailable")
            return self._pull(self.local.find_number(self.repo, int(path.rsplit("/", 1)[-1])))
        raise AssertionError(path)

    def runner(self, argv, env, **kwargs):
        if "push" in argv and "--porcelain" in argv:
            index = argv.index("push")
            argv = [*argv[:index], "-c", "protocol.file.allow=always", *argv[index:-2],
                    str(self.local.repositories[self.repo]), argv[-1]]
            env = {key: value for key, value in env.items() if not key.startswith("GIT_CONFIG_")}
        return run(argv, env, **kwargs)


class PagedPublicationLookup:
    """The final pre-POST recheck sees a short page; an existing closed PR is on page two."""

    def __init__(self, opener, local, repository, render, has_pushed):
        self.opener, self.local, self.repository, self.render = opener, local, repository, render
        self.has_pushed = has_pushed
        self.initial_after_push = False
        self.pages = []
        self.pull = None

    def __call__(self, request, *, timeout):
        url = urlsplit(request.full_url)
        if request.method != "GET" or not url.path.endswith("/pulls") or not self.has_pushed():
            return self.opener(request, timeout=timeout)
        if not self.initial_after_push:
            self.initial_after_push = True
            return self.opener(request, timeout=timeout)

        query = {key: values[0] for key, values in parse_qs(url.query).items()}
        assert query["state"] == "all"
        page = query.get("page", "1")
        self.pages.append(page)
        if self.pull is None:
            branch = query["head"].split(":", 1)[1]
            self.pull = self.local.create(self.repository, branch, "main", "Fixture PR", "Already closed")
            self.local.update(self.repository, self.pull["number"], state="closed")
        headers = Message()
        if page == "1":
            next_url = url._replace(query=urlencode({**query, "page": "2"})).geturl()
            headers["Link"] = f'<{next_url}>; rel="next"'
            rows = []
        elif page == "2":
            rows = [self.render(self.local.find_number(self.repository, self.pull["number"]))]
        else:
            raise AssertionError(f"Unexpected pull listing page {page}")
        return addinfourl(BytesIO(json.dumps(rows).encode()), headers, request.full_url, 200)


class FakeDecisionsAPI:
    """A loopback Subspace Decisions API: POST /api/v1/decisions, GET /api/v1/decisions/{id}, and GET
    /api/v1/decisions?tag=… to search. Each request needs the bearer token the API would accept: token, a string or
    a predicate on the token, refuses anything else with 401. A decision's tags follow the API's rule (TAG). answer()
    records an admin's answer as the API would after a chat or web answer. Use it as a context manager; base_url is
    its origin. It deliberately stays a minimal subset of the Decisions API: only what the Engineer's decisions client
    uses. While drop_created is true, a create commits and then the connection closes without a response, as when a
    response is lost. With create_gate set to an Event, a create commits only once the event is set, as a slow
    server's would after a client's timeout."""

    REQUIRED = ("projectId", "title", "decidedOn", "decision")
    TOKEN = "example-agent-token"
    # The API's decision tags: lower-case slugs of at most 40 characters, at most 20 of them (subspace-api's Slug).
    TAG = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
    TAG_LENGTH, TAG_COUNT = 40, 20

    def __init__(self, token=TOKEN):
        self.decisions, self.requests, self.lock = {}, [], threading.Lock()
        self.accepts = token if callable(token) else token.__eq__
        self.drop_created = False
        self.create_gate = None  # an Event a create waits on before it commits, as a slow server's does
        self.conflict_header = None
        self.creates_arrived = 0
        api = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def reply(self, status, body, kind="application/json"):
                data = json.dumps(body).encode()
                with suppress(BrokenPipeError, ConnectionResetError):  # A client that gave up hears nothing.
                    self.send_response(status)
                    self.send_header("Content-Type", kind)
                    self.send_header("Content-Length", str(len(data)))
                    if status == 409 and api.conflict_header:
                        self.send_header("Subspace-Problem-Type", api.conflict_header)
                    self.end_headers()
                    self.wfile.write(data)

            def problem(self, status, detail):
                self.reply(status, {"status": status, "detail": detail}, "application/problem+json")

            def authorised(self):
                scheme, _, token = self.headers.get("Authorization", "").partition(" ")
                try:
                    return scheme == "Bearer" and bool(token) and api.accepts(token) is True
                except Exception:  # A broken verifier must not drop the connection.
                    return False

            def respond(self, method, path, query, authorised, body, malformed):
                if not authorised:
                    return 401, "The bearer access token is invalid or expired."
                if malformed:
                    return 400, malformed
                try:
                    return api.route(method, path, parse_qs(query), body)
                except Exception:
                    return 500, "The fixture could not handle the request."

            def handle_request(self, method):
                body, malformed = None, None
                try:
                    parts = urlsplit(self.path)
                    path, query = parts.path, parts.query
                except ValueError:
                    path, query = self.path, ""
                    malformed = "Invalid request target."
                try:
                    raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                except ValueError:
                    raw = b""
                    malformed = malformed or "Invalid request body length."
                authorised = self.authorised()
                try:  # Decode even on refusal so the request record retains a valid body.
                    body = json.loads(raw) if raw else None
                except (ValueError, RecursionError):
                    malformed = malformed or "Invalid request JSON."
                if method == "POST" and api.create_gate is not None:
                    api.creates_arrived += 1
                    api.create_gate.wait(10)  # Still committing after the client has given up.
                with api.lock:
                    status, reply = self.respond(method, path, query, authorised, body, malformed)
                    api.requests.append({"method": method, "path": path, "query": query, "body": body, "status": status})
                    if api.drop_created and method == "POST" and status == 201:
                        self.close_connection = True  # Committed; the response is lost.
                        return None
                return self.reply(status, reply) if status < 400 else self.problem(status, reply)

            def do_GET(self):
                self.handle_request("GET")

            def do_POST(self):
                self.handle_request("POST")

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base_url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    @staticmethod
    def decode_segment(text):
        return urlsafe_b64decode(text + "=" * (-len(text) % 4))

    @staticmethod
    def signed_by(certificate, audience):
        """Accept only the fixture's enrolled Ed25519 certificate and the intended service identity."""
        der = subprocess.run(("/usr/bin/openssl", "x509", "-in", certificate, "-outform", "DER"),
                             check=True, capture_output=True, timeout=VERIFY_SECONDS).stdout
        fingerprint = hashlib.sha256(der).hexdigest()

        def verify(token):
            try:
                protected, payload, signature = token.split(".")
                decode = FakeDecisionsAPI.decode_segment
                header, claims = json.loads(decode(protected)), json.loads(decode(payload))
                raw_signature = decode(signature)
                message = f"{protected}.{payload}".encode("ascii")
            except ValueError:
                return False
            if (not isinstance(header, dict) or not isinstance(claims, dict)
                    or (header.get("alg"), header.get("typ"), header.get("kid")) != ("EdDSA", "subspace-agent+jwt", fingerprint)
                    or (claims.get("iss"), claims.get("sub"), claims.get("aud")) != ("subspace-agent", fingerprint, audience)
                    or len(raw_signature) != 64):
                return False
            with tempfile.TemporaryDirectory() as checking:
                data, sig = (Path(checking) / name for name in ("data", "signature"))
                data.write_bytes(message)
                sig.write_bytes(raw_signature)
                checked = subprocess.run(("/usr/bin/openssl", "pkeyutl", "-verify", "-rawin", "-certin", "-inkey",
                                          certificate, "-in", data, "-sigfile", sig), capture_output=True, timeout=VERIFY_SECONDS)
                return checked.returncode == 0

        return verify

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_exc):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()

    def route(self, method, path, query, body):
        if method == "POST" and path == "/api/v1/decisions":
            missing = [field for field in self.REQUIRED if not (body or {}).get(field)]
            options = ((body or {}).get("choices") or {}).get("options", [])
            tags = (body or {}).get("tags", [])
            if missing or (options and len(options) < 2):
                return 400, f"missing {', '.join(missing)}" if missing else "choices need two options"
            if (not isinstance(tags, list) or len(tags) > self.TAG_COUNT
                    or not all(isinstance(name, str) and len(name) <= self.TAG_LENGTH and self.TAG.fullmatch(name)
                               for name in tags)):
                return 400, "tags must be lower-case slugs of at most 40 characters"
            number = len(self.decisions) + 1
            decision = {**body, "id": f"00000000-0000-4000-8000-{number:012d}", "identifier": f"D-{number}",
                        "status": body.get("status") or "proposed", "selectedOptionId": None, "version": 1}
            self.decisions[decision["id"]] = decision
            return 201, decision
        if method == "GET" and path == "/api/v1/decisions":
            tags = query.get("tag", [])
            items = [item for item in self.decisions.values() if all(name in item.get("tags", []) for name in tags)]
            return 200, {"items": items, "nextCursor": None}
        if method == "GET" and path.startswith("/api/v1/decisions/"):
            decision = self.decisions.get(path.rsplit("/", 1)[1])
            return (200, decision) if decision else (404, "No such decision.")
        return 404, "No such route."

    def answer(self, identifier, option):
        """Record the admin's answer: the decision is accepted with option selected, at the next version."""
        with self.lock:
            decision = next(item for item in self.decisions.values() if identifier in (item["id"], item.get("identifier")))
            if option not in {choice["id"] for choice in decision["choices"]["options"]}:
                raise ValueError(f"{identifier} has no option {option}")
            decision.update(status="accepted", selectedOptionId=option, version=decision["version"] + 1)
            return decision

    def created(self):
        """The POSTs the API accepted (201), not the ones it refused."""
        with self.lock:
            return [request for request in self.requests if request["method"] == "POST" and request.get("status") == 201]


SCRIPTED_MODEL = r'''
import json, os, sys
from pathlib import Path

here = Path(__file__).resolve().parent
args = sys.argv[1:]
with (here / "calls.jsonl").open("a") as calls:
    calls.write(json.dumps({"args": args, "cwd": os.getcwd()}) + "\n")
if "run" in args:
    steps = sorted(here.glob("step-*.json"))
    if not steps:
        # As OpenCode reports a provider that cannot answer: an error event alone, which the launcher may retry.
        print(json.dumps({"type": "error", "sessionID": sid,
                          "error": {"type": "provider.unavailable", "message": "fixture: no scripted steps left"}}))
        sys.exit(1)
    step = json.loads(steps[0].read_text())
    steps[0].rename(steps[0].with_suffix(".done"))
    # A repair job names its checkout in the attached file; any other job edits the working directory.
    job = Path(args[args.index("--file") + 1]) if "--file" in args else None
    root = Path(json.loads(job.read_text()).get("checkout", ".")) if job and job.suffix == ".json" else Path.cwd()
    for name, text in step["files"].items():
        path = root / name
        if text is None:
            path.unlink()
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
    print(json.dumps({"type": "tool_use", "sessionID": sid, "part": {"tool": "edit", "files": sorted(step["files"])}}))
    print(json.dumps({"type": "text", "sessionID": sid, "part": {"text": step["answer"]}}))
    print(json.dumps({"type": "step_finish", "sessionID": sid, "part": {"reason": "stop"}}))
else:
    print(json.dumps({"info": {"id": sid, "model": {"providerID": "fixture", "id": "scripted-model"}}}))
'''


class ScriptedModel:
    """A stub opencode at path: each `run` applies the next scripted step's files to its working directory (the
    worktree an attempt edits), or to the checkout a repair job's attached file names, and prints OpenCode's JSON events, in the session SESSION; `session export` names the
    fixture model. With no steps left a run fails with a provider error, as engineer_launcher.classify reads one.
    Every call is recorded with its working directory."""

    SESSION = "ses_scripted"

    def __init__(self, directory):
        self.directory = Path(directory)
        self.directory.mkdir(parents=True, exist_ok=True)
        self.path = self.directory / "opencode"
        self.path.write_text(f"#!{sys.executable}\nsid = {self.SESSION!r}\n" + SCRIPTED_MODEL)
        self.path.chmod(0o755)

    def script(self, *steps):
        """Queue steps, each (files, answer): files as {path: text, or None to delete}."""
        offset = len(list(self.directory.glob("step-*")))
        for index, (files, answer) in enumerate(steps, offset):
            (self.directory / f"step-{index:03d}.json").write_text(json.dumps({"files": files, "answer": answer}))

    def calls(self):
        log = self.directory / "calls.jsonl"
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
