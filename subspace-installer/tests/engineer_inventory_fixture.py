"""Local Git repositories and stubbed process observations for the source inventory tests."""

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest

import engineer_declare as declare
import engineer_git as git_reader
import engineer_inventory as inv
import engineer_observe as observe
import engineer_trust as trust
from engineer_source_cache import SourceCache
import fleet_sections
from fleet_sections import GATEWAY_BUN, STARGATE_MAIN, gateway_argv, gateway_unit_argv, source_checkout
from unittest.mock import patch


GIT_ENV = {**os.environ, "GIT_AUTHOR_NAME": "Fixture", "GIT_AUTHOR_EMAIL": "fixture@example.com",
           "GIT_COMMITTER_NAME": "Fixture", "GIT_COMMITTER_EMAIL": "fixture@example.com",
           "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
# Local fixtures are file:// remotes; production accepts https:// only.
SCHEMES = ("https", "file")
REMOTES = re.compile(r"(https|file)://\S+")
# The entrypoint every fixture Stargate commit has.
MAIN = STARGATE_MAIN


def bun():
    """The installer's Bun, under the installer directory as local_producers points it."""
    return str(observe.APP / GATEWAY_BUN)


def gateway_unit():
    """A gateway unit's definition: the installer's gateway unit command."""
    return " ".join(gateway_unit_argv(observe.APP, "/etc/subspace-fleet/gateway.json"))


def launch(entrypoint, config="/etc/stargate.json"):
    """The command line the installer's gateway launch runs, as one string."""
    return " ".join(gateway_argv(observe.APP, entrypoint, ("start",), config))


def image_id(name):
    """The full image ID a fixture names by a short name."""
    return "sha256:" + hashlib.sha256(name.encode()).hexdigest()


def git(*args, cwd=None, input=""):
    return subprocess.run(["git", *args], cwd=cwd, env=GIT_ENV, check=True, capture_output=True, text=True,
                          input=input).stdout.strip()


def head(directory, runner=None, trusted=None):
    """The Head read_repository reads for directory."""
    return git_reader.read_repository(directory, trusted or trust.trusted_uids(), runner or Runner(), certify=False).head


def local_producers(test, fx):
    """Point GitHub, the remotes producers accept and their default remotes at fx's local remotes, for test."""
    for module, name, value in ((declare, "GITHUB", f"file://{fx.root}/"), (fleet_sections, "HTTPS_GIT_URL", REMOTES),
                                (fleet_sections, "STARGATE_REPO", url(fx.stargate_oss)),
                                (fleet_sections, "SUBSPACE_REPO", url(fx.subspace_oss))):
        patcher = patch.object(module, name, value)
        patcher.start()
        test.addCleanup(patcher.stop)
    for module, name, value in ((observe, "APP", fx.app), (trust, "INSTALLER_OWNERS", fx.owners)):
        patcher = patch.object(module, name, value)  # The installer's directory and owner, here.
        patcher.start()
        test.addCleanup(patcher.stop)
    patcher = patch.object(fleet_sections, "LAUNCH_RECORDS", fx.root / "run/launch")
    patcher.start()
    test.addCleanup(patcher.stop)


def installed_paths(test, fx):
    """Put the installer's files the inventory reads at fixed paths under fx's root for test: the installed payload
    (absent unless a test copies one in), and the unit lists, beside the installed fleet.json."""
    for name, path in (("BOOTSTRAP_CHECKOUT", "opt/subspace/bootstrap"), ("UNITS", "etc/units"),
                       ("RETIRED_UNITS", "etc/retired-units")):
        patcher = patch.object(inv, name, fx.root / path)
        patcher.start()
        test.addCleanup(patcher.stop)


class GitTagCatalogue:
    """The offline fixture publishes every local Git tag; production never infers this from a URL."""

    def __init__(self, cache):
        self.cache = cache

    def published(self, repo):
        return self.cache.remote_tags(repo).keys()

    def latest(self, repo):
        from stargate_pin import ordered_tags

        tags = ordered_tags(self.published(repo))
        return tags[0] if tags else None


def github_fixture_cache(root, remotes):
    """Use real Git against local repos, mapped from the public names passed to the HTTP catalogue."""
    from engineer_git import run
    from engineer_source_cache import SourceCache

    root.mkdir(mode=0o700)
    rewrites = tuple((f"url.{local.as_uri()}.insteadOf", remote) for remote, local in remotes.items())
    return SourceCache(root, run, schemes=("https", "file"), credentials=rewrites)


def url(path):
    return f"file://{path}"


def inventory(config, runner, fetch_upstream=True):
    """The inventory, with the default remotes as local_producers points them."""
    return inv.inventory(config, inv.host_for(config, runner, fetch_upstream, schemes=SCHEMES, process=runner.process))


def fetch(remote, commit, root, runner, oss=None, *, schemes=SCHEMES):
    """The merge base of commit, proven at remote, with oss, through a SourceCache at root."""
    root.mkdir(mode=0o700, exist_ok=True)
    return SourceCache(root, runner, schemes=schemes).merge_base(remote, commit, oss)


def invocation(unit):
    """The InvocationID a fixture unit runs in."""
    return hashlib.md5(unit.encode()).hexdigest()


def entrypoint_checkout(command):
    """The checkout whose STARGATE_MAIN a command line runs, or None."""
    entries = [word for word in command.split() if word.endswith("/" + MAIN)]
    return Path(entries[0][:-len(MAIN) - 1]) if entries else None


class Runner:
    """Real Git; systemctl and docker answered from dictionaries, units as (state, ExecStart) and optionally the
    running process's command line, which is otherwise ExecStart's ("" for none: MainPID 0); containers as
    "state|image|label", where the label is the image's unless images gives image labels. Records every command.
    Launch records are written explicitly (Fixture.launch, Fixture.started)."""

    def __init__(self, units=None, containers=None, git_errors=None, images=None):
        self.units, self.containers, self.calls = units or {}, containers or {}, []
        self.git_errors, self.images = git_errors or {}, images

    def __call__(self, args, env=None, timeout=120, binary=False, umask=-1, *, grouped=False):
        if tuple(args[:3]) == (*observe.SUDO, observe.DOCKER):
            args = args[2:]  # Docker is read via the Engineer's sudo grant (observe.Docker); recorded without it.
        self.calls.append(list(args))
        for path, error in self.git_errors.items():
            if args[0] == "git" and any(arg.endswith(f"={path}") for arg in args):
                return git_reader.Result(128, b"" if binary else "", error)
        if args[0] == observe.SYSTEMCTL:
            unit = args[-1]
            if unit not in self.units:
                return git_reader.Result(1, "", f"Unit {unit} could not be found.")
            state, start = self.units[unit][:2]
            exited = len(self.units[unit]) > 2 and self.units[unit][2] == ""
            pid = self.pid(unit) if state not in observe.STOPPED_STATES and not exited else 0
            return git_reader.Result(0, f"ActiveState={state}\nExecStart={{ path={start.split()[0]} ; "
                                        f"argv[]={start} ; }}\nMainPID={pid}\n"
                                        f"InvocationID={invocation(unit) if pid else ''}\n")
        if args[0] == observe.DOCKER and args[3:5] == ["container", "ls"]:
            return git_reader.Result(0, "".join(f"{name}\n" for name in self.containers))
        if args[0] == observe.DOCKER and "--type=image" in args:
            labels = {image_id(spec.split("|")[1]): spec.split("|")[2] for spec in self.containers.values()
                      if isinstance(spec, str)} if self.images is None else {
                image_id(name): label for name, label in self.images.items()}
            if args[-1] not in labels:
                return git_reader.Result(1, "", f"Error: No such image: {args[-1]}")
            label = labels[args[-1]]
            return git_reader.Result(0, json.dumps({"Id": args[-1],
                                                   "GraphDriver": {"Name": "overlay2", "Data": {"UpperDir": "/fixture/diff"}},
                                                   "Config": {"Labels": {observe.REVISION_LABEL: label} if label else None}}) + "\n")
        if args[0] == observe.DOCKER:
            if args[-1] not in self.containers:
                return git_reader.Result(1, "", f"Error: No such object: {args[-1]}")
            container = self.containers[args[-1]]
            if isinstance(container, git_reader.Result):
                return container
            # "state|image|label", or with a fourth field, the canonical name Docker answers with (an ID prefix
            # matches another container's).
            state, image, label, *named = container.split("|")
            labels = {observe.REVISION_LABEL: label} if label else None
            return git_reader.Result(0, json.dumps({"Name": (named or [f"/{args[-1]}"])[0], "State": {"Status": state},
                                                    "Image": image_id(image), "Config": {"Labels": labels}}) + "\n")
        return git_reader.run(args, env, timeout, binary=binary, umask=umask, grouped=grouped)

    def pid(self, unit):
        return 1000 + sorted(self.units).index(unit)

    def process(self, pid):
        """A fixture unit's main Process: its command line, run by the executable its first word names, whose identity
        is that file's (none for a file that does not exist)."""
        unit = sorted(self.units)[int(pid) - 1000]
        words = (self.units[unit][2] if len(self.units[unit]) > 2 else self.units[unit][1]).split()
        found = fleet_sections.identity(os.stat(words[0])) if os.path.exists(words[0]) else None
        return observe.Process(words[0], words, found)

    def fetches(self):
        return [call for call in self.calls if call[:1] == ["git"] and "fetch" in call]

    def git_paths(self):
        return " ".join(arg for call in self.calls if call[:1] == ["git"] for arg in call)


class Host:
    """Empty upstream Subspace and Stargate remotes and an installer-style host, with the helpers that give them
    history: each fixture builds its own on top. The inventory helpers (config, roster, payload, gateway and launch
    records) stay here on purpose: the update tests run the inventory over their own history in later pull requests."""

    def __init__(self, root):
        self.root = Path(root)
        self.subspace_oss = self.remote("oss/subspace.git")
        self.stargate_oss = self.remote("oss/stargate.git")
        self.app = self.root / "opt"
        self.src = fleet_sections.sources_root(self.app)
        # The installer's Bun, which launches measure, and the accounts that alone may change what they measure.
        (self.app / fleet_sections.GATEWAY_BUN).parent.mkdir(parents=True)
        (self.app / fleet_sections.GATEWAY_BUN).write_text("#!/bin/sh\n")
        (self.app / fleet_sections.GATEWAY_BUN).chmod(0o755)
        self.owners = frozenset({0, os.getuid()})
        self.inputs = self.root / "inputs"
        self.inputs.mkdir()

    def remote(self, name):
        path = self.root / name
        git("init", "--quiet", "--bare", "--initial-branch=main", str(path))
        git("config", "uploadpack.allowFilter", "true", cwd=path)
        return path

    def commit_files(self, remote, files, message, branch="main"):
        """Commit files ({path: text, or None to delete}) to remote's branch in one commit, starting the branch if
        remote has none, and return the commit."""
        with tempfile.TemporaryDirectory(dir=self.root) as work:
            if git("ls-remote", "--heads", str(remote), branch):
                git("clone", "--quiet", "--branch", branch, str(remote), work)
            else:
                git("init", "--quiet", f"--initial-branch={branch}", work)
            for name, text in files.items():
                if text is None:
                    git("rm", "--quiet", name, cwd=work)
                    continue
                (Path(work) / name).parent.mkdir(parents=True, exist_ok=True)
                (Path(work) / name).write_text(text)
                git("add", name, cwd=work)
            git("commit", "--quiet", "-m", message, cwd=work)
            git("push", "--quiet", str(remote), f"HEAD:{branch}", cwd=work)
            return git("rev-parse", "HEAD", cwd=work)

    def commit(self, remote, name, text):
        return self.commit_files(remote, {name: text}, f"change {name}")

    def fork_repository(self, upstream, name, at, files, message):
        """A fork remote at name: upstream at commit at, plus one commit of files only the fork has. Returns (fork,
        that commit)."""
        fork = self.remote(name)
        git("push", "--quiet", str(fork), f"{at}:refs/heads/main", cwd=upstream)
        return fork, self.commit_files(fork, files, message)

    def checkout(self, name, remote, commit):
        """The installer's checkout_source layout: <src>/<name>-<sha>, detached at the commit."""
        path = source_checkout(self.app, name, commit)
        if not path.exists():
            git("init", "--quiet", str(path))
            git("fetch", "--quiet", "--depth=1", str(remote), commit, cwd=path)
            git("checkout", "--quiet", "--detach", "FETCH_HEAD", cwd=path)
            # As checkout_source does: readable by everyone, which changes every file's ctime after the checkout.
            subprocess.run(["chmod", "-R", "a+rX", str(path)], check=True)
        return path

    def deployment(self, pins):
        """The deployment repository, with pins.json committed: an object, or raw text."""
        path = self.root / "example-deployment"
        path.mkdir(exist_ok=True)
        (path / "pins.json").write_text(pins if isinstance(pins, str) else json.dumps(pins))
        git("init", "--quiet", str(path))
        git("add", "pins.json", cwd=path)
        git("commit", "--quiet", "-m", "pins", cwd=path)
        return path

    def fleet(self, value):
        """The installed fleet.json: document(value)."""
        path = self.root / "etc/fleet.json"
        path.parent.mkdir(exist_ok=True)
        path.write_text(json.dumps(self.document(value)))
        return path

    def document(self, value):
        """A fleet.json: value, over the sections every fleet.json has (remote IRC unless value names its own)."""
        return {"slug": "example", "name": "Example", "rearAdmiral": {}, "captains": [], "irc": self.remote_irc(),
                **value}

    def config(self, components=None, units=(), deployment=None, fleet=None, roster=None):
        """engineer.json naming units, and the installer's unit list naming roster (units unless given)."""
        self.roster(units if roster is None else roster)
        base = {"subspace": {"ref": None}, "stargate": {"ref": None}}
        for name, extra in (components or {}).items():
            base.setdefault(name, {}).update(extra)
        (self.root / "state").mkdir(exist_ok=True)  # As the installer makes the Engineer's state directory.
        return {"fleet": "example", "stateDir": str(self.root / "state"), "setupInputs": str(self.inputs),
                "fleetConfig": str(fleet or self.root / "etc/missing.json"),
                "deploymentRepository": str(deployment) if deployment else None,
                "components": base, "units": list(units)}

    def roster(self, units, retired=None):
        """The installer's unit lists (inv.UNITS, and inv.RETIRED_UNITS unless retired is None)."""
        inv.UNITS.parent.mkdir(exist_ok=True)
        inv.UNITS.write_text("".join(f"{unit}\n" for unit in units))
        if retired is None:
            inv.RETIRED_UNITS.unlink(missing_ok=True)
        else:
            inv.RETIRED_UNITS.write_text("".join(f"{unit}\n" for unit in retired))

    def compose(self):
        """A local IRC compose section as runtime.py requires it, from the Subspace remote."""
        return {"operator": "ircop", "repo": url(self.subspace_oss)}

    def local_irc(self, ref, **compose):
        """A local irc section the installer accepts, its compose at ref."""
        return {"mode": "local", "allowedAccounts": ["operator"], "compose": {**self.compose(), "ref": ref, **compose}}

    @staticmethod
    def remote_irc():
        """A remote irc section the installer accepts."""
        return {"mode": "remote", "host": "irc.example.com", "allowedAccounts": ["operator"]}

    def payload(self, record, directory):
        """A copy of the host installer's payload at directory, with its source.json (an object, raw text, or None
        for none)."""
        shutil.rmtree(directory, ignore_errors=True)
        (directory / "subspace-installer").mkdir(parents=True)
        (directory / "subspace-installer/install.sh").write_text("#!/bin/sh\n")
        if record is not None:
            (directory / "source.json").write_text(record if isinstance(record, str) else json.dumps(record))
        return directory

    def gateway(self, commit, state="active"):
        """A gateway unit, by its definition runtime.py's launcher, whose process runs runtime.py's gateway exec with
        the entrypoint the fixture commits."""
        directory = self.src / f"stargate-{commit}"
        return (state, gateway_unit(), launch(f"{directory}/{MAIN}"))

    def launch(self, unit, directory, invocation_id=None, clean=None):
        """Write unit's launch record as its ExecStartPre would: measure_launch of directory, in invocation_id (the
        unit's fixture invocation unless given), with clean only as an override. A refused measurement writes none
        and is returned."""
        try:
            measured = fleet_sections.measure_launch(str(directory), invocation_id or invocation(unit), self.app,
                                                     git_reader.run)
        except fleet_sections.Invalid as error:
            return error
        path = fleet_sections.launch_record(unit)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(fleet_sections.encode_launch(measured if clean is None else measured._replace(clean=clean)))
        return None

    def started(self, units):
        """units, each running gateway unit that runs a checkout launched first (launch)."""
        for unit, (state, start, *running) in units.items():
            directory = entrypoint_checkout((running or [start])[0])
            if state not in observe.STOPPED_STATES and directory and (directory / ".git").exists():
                self.launch(unit, directory)
        return units


class Fixture(Host):
    """Upstream Subspace and Stargate, a fictional organisation's Subspace fork, and installer-style checkouts."""

    def __init__(self, root):
        super().__init__(root)
        # As Subspace does, every commit has the local IRC project's manifest.
        self.commit(self.subspace_oss, "subspace-irc/compose.yaml", "services: {}\n")
        self.u1 = self.commit(self.subspace_oss, "README.md", "Subspace one\n")
        self.fork, self.private = self.fork_repository(self.subspace_oss, "example-org/subspace.git", self.u1,
                                                       {"policy.txt": "example-org local rule\n"}, "change policy.txt")
        self.u2 = self.commit(self.subspace_oss, "README.md", "Subspace two\n")
        self.st1 = self.commit(self.stargate_oss, MAIN, "one\n")
        self.st2 = self.commit(self.stargate_oss, MAIN, "two\n")


class InventoryTestCase(unittest.TestCase):
    """The local inventory test host shared by the Git, fetch and reporting suites."""

    def setUp(self):
        self.umask = os.umask(0o022)  # as the installer makes checkouts: writable by their owner only
        self.temp = tempfile.TemporaryDirectory()
        self.fx = Fixture(self.temp.name)
        # pins.json names GitHub repositories; here owner/name resolves to the fixture's <root>/owner/name.git.
        local_producers(self, self.fx)
        installed_paths(self, self.fx)

    def tearDown(self):
        self.temp.cleanup()
        os.umask(self.umask)

    def deployed(self, repo, commit, local_changes=False):
        """The installed payload's source.json, as the host installer writes it."""
        self.fx.payload({"repo": url(repo), "commit": commit, "localChanges": local_changes}, inv.BOOTSTRAP_CHECKOUT)


class SourceInventoryTestCase(InventoryTestCase):
    """Shared helpers for gateway, Docker/payload and declaration evidence."""

    def launcher(self, running):
        live = self.fx.checkout("stargate", self.fx.stargate_oss, running) / MAIN
        return ("active", gateway_unit(), launch(live))

    def stargate(self, runner, fleet=None, **config):
        config = {**self.fx.config(units=list(runner.units), fleet=fleet), **config}
        return inventory(config, runner, fetch_upstream=False)["components"]["stargate"]

    def payload(self, record, directory=None):
        return self.fx.payload(record, directory or self.fx.root / "payload")

    def answers(self, value):
        (self.fx.inputs / "answers.json").write_text(json.dumps(value))
