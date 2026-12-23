#!/usr/bin/python3 -IS
"""Rehearse the private upstream handoff (integrate) on a disposable VM (SUB-174 option B). No GitHub writes.

Run as root, as the script itself, from a trusted, root-owned clean source archive, on a VM marked disposable
(/etc/subspace-disposable):

  engineer_rehearse_handoff.py --yes --subspace-repo file:///MIRROR --stargate-repo file:///MIRROR \\
      --installed SUBSPACE STARGATE --candidate SUBSPACE STARGATE --synthetic-release-tag TAG

It makes a disposable private fork: a bare Git repository in a fresh state directory, holding the installed
Subspace commit plus one private commit with its own engineer checks. It then drives the real planner with the real
integrate step (engineer_integrate.Integrator through Production.integrate): the candidate release resolves over the
mirrors, is merged into the fork on the engineer/upstream-subspace-... branch, checked with the installer's and the
fork's checks, and pushed to the fork. The pull request lifecycle is a stand-in: a local forge (LocalForge, served
through the real Forge client, LocalTransport) behind Production's forge_resolver seam, with a synthetic token, which
the rehearsal reviews by running the fork's checks and merging. The fork keeps that forge's logical GitHub URL
everywhere the planner records it, so the integrator runs production's own fork identity check (remote_key) unpatched;
only the Git runner serves that URL from the local bare fork (the transport stand-in, labelled in the evidence). The rehearsal ends once integrate has selected the
merged fork commit; effective and the pair test are the main rehearsal's (engineer_rehearse_update.py). It passes
only if integrate:subspace is done, the fork's pull request's last CI run succeeded, the pull request merged, and its
merge commit, the fork's main and integrate's selected commit are one commit; otherwise it names what disagreed.

Scratch is the Engineer's own update scratch, engineer_model.UPDATE_SCRATCH (/var/lib/subspace-fleet/engineer/pairs,
its dedicated tmpfs): --scratch defaults to it and any other path is refused before anything changes, because the
Engineer shares a check export with its check group (share_check_export) only under that scratch.

Everything that touches Git runs as the Engineer, as the update unit runs the planner (User=ss-fleet-engineer, its
initgroups plus SupplementaryGroups=ss-fleet-engineer-check, UMask=0077). Git refuses a repository another account
owns, and no trust override is added, so the --subspace-repo and --stargate-repo mirrors must be file:// mirrors owned
by ss-fleet-engineer: the throwaway Subspace copy holding the synthetic tag too (cp -a, then chown -R). Root checks
that before anything changes, makes a fresh state directory and hands it to the Engineer, and nothing more. The
state goes in a fresh directory root makes 0711 inside --state (default /var/lib/subspace-rehearsal-handoff); root
never changes the mode of a --state it did not make, and refuses one the Engineer cannot already traverse. A forked
child closes every descriptor of root's (the acceptance lock, the evidence) but 0, 1, 2 and its result file, takes
the Engineer's uid, gid and exact groups, and then makes the fork and the local forge in that state and runs check()
through integrate, with its source cache in a temporary directory under the scratch, as check_installation does. Its
checks and privileged commands escalate through sudo -n, as in production, so a guest whose Engineer has no sudo rule
fails up front. The child may import from the root-owned source archive, which must be readable by the Engineer. It
writes only its own state and scratch; root writes inputs.json, handoff.json and the evidence from its JSON result,
as the same closed projection as the update rehearsal's (SHAs, counts, check names and states; never a URL, path,
pull request text or exception text), with the full records in the private diagnostics.

The candidate is rarely a tagged release, so name a synthetic release tag for it (--synthetic-release-tag, matching
the stable pattern subspace-desktop-vX.Y.Z and newer than every other such tag in the mirror). Create that tag only in
a throwaway copy of the Subspace mirror (cp -a MIRROR COPY; git -C COPY tag -a TAG -m "rehearsal only, not a
release" CANDIDATE) and point --subspace-repo at the copy. The tag will usually collide with the next real release:
a mirror that keeps it refuses the real tag on fetch and resolves the candidate as that release ever after. If a copy
was not possible, delete the tag straight after the run (git -C MIRROR tag -d TAG). Never push it anywhere. The
rehearsal fails unless resolution picks exactly that tag for the candidate.
"""

import sys

sys.dont_write_bytecode = True  # root never writes bytecode into the archive it proves

import os  # noqa: E402
import stat  # noqa: E402

SIBLING = "engineer_rehearse_update.py"
SCOPE = "subspace+stargate"
FORK_URL = "https://github.com/example-org/subspace.git"  # the fork's logical URL, as LocalTransport names it
LABEL = {"standIns": ["release-catalogue", "baseline", "forge (pull request lifecycle)",
                      "transport (the fork's GitHub URL is served from a local bare repository)"],
         "skipped": ["effective", "decide", "pair-test", "deploy-repo"]}
RUNS = 16
NEEDS = ("the guest needs the ss-fleet-engineer account and check group, the Engineer's sudoers rule, file:// mirrors "
         "owned by ss-fleet-engineer (the Subspace copy with the synthetic tag included, so not under /root), and the "
         "root-owned source archive readable by ss-fleet-engineer")
CHECKS = ('{"checks": [{"name": "bash-syntax", "run": ["bash", "-n", "subspace-installer/install.sh"], '
          '"timeoutSeconds": 60, "network": false}]}\n')


def untrusted_path(here, siblings, owner=0):
    """Why a directory from / down to here, or a sibling about to be imported from it, could be changed by anyone
    but root, or None. Only os and stat: it runs before root imports anything from the archive."""
    paths, path = [os.sep], os.sep
    for part in here.split(os.sep)[1:]:
        path = os.path.join(path, part)
        paths.append(path)
    for path in (*paths, *(os.path.join(here, name) for name in siblings)):
        try:
            info = os.lstat(path)
        except OSError:
            return f"{path} cannot be inspected"
        if stat.S_ISLNK(info.st_mode) or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)) \
                or info.st_uid != owner or info.st_mode & 0o022:
            return f"{path} is not a root-owned file or directory that only root can write"
    return None


def unclean_archive(here):
    """Why the archive's subspace-installer lib and tests (here is tests) could make root run code it did not
    prove, or None: any __pycache__ directory or .pyc file (bytecode the loader would prefer to the proved source),
    or any module or package named like a standard library module (it would shadow it on sys.path). Only os and
    sys."""
    installer = os.path.dirname(here)
    for top in ("lib", "tests"):
        folder = os.path.join(installer, top)
        for entry in sorted(os.listdir(folder)):
            stem = entry[:-3] if entry.endswith(".py") else entry
            if stem in sys.stdlib_module_names and (entry.endswith(".py") or os.path.isdir(os.path.join(folder, entry))):
                return f"{os.path.join(folder, entry)} shadows the standard library module {stem}"
        for parent, directories, files in os.walk(folder):
            for name in (*directories, *files):
                if name == "__pycache__" or name.endswith((".pyc", ".pyo")):
                    return f"{os.path.join(parent, name)} is bytecode, not proved source"
    return None


def load_proved(name, path):
    """The module at exactly path, the file the guard proved, registered as name: no sys.path lookup."""
    import importlib.util

    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def guard(invoked):
    """The proved archive, by the main rehearsal's guard. Before root imports that sibling, which imports
    engineer_prepare_update, every directory from / to them and both files must be root's alone."""
    here = os.path.dirname(os.path.abspath(invoked))
    siblings = (SIBLING, "engineer_prepare_update.py")
    refused = untrusted_path(here, siblings) or unclean_archive(here)
    if refused:
        sys.exit(f"engineer-rehearse-handoff: run only from a trusted, root-owned clean source archive: {refused}")
    return load_proved("engineer_rehearse_update", os.path.join(here, SIBLING)).guard(invoked, siblings)


PRIVATE_FILES = {".subspace/engineer-checks.json": CHECKS,
                 "PRIVATE-FORK.md": "A disposable private fork for the handoff rehearsal.\n"}


def git(*argv, cwd=None, stdin=None, env=None):
    """Git with no configuration but the harness's own: an empty private HOME, no global or system config and
    nothing inherited from the caller's environment."""
    import subprocess
    import tempfile

    from engineer_git import GIT_TIMEOUT

    with tempfile.TemporaryDirectory(prefix="rehearsal-git-home-") as home:
        clean = {"PATH": "/usr/bin:/bin", "HOME": home, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
                 "LC_ALL": "C", "GIT_TERMINAL_PROMPT": "0",
                 "GIT_AUTHOR_NAME": "Rehearsal", "GIT_AUTHOR_EMAIL": "rehearsal@example.com",
                 "GIT_COMMITTER_NAME": "Rehearsal", "GIT_COMMITTER_EMAIL": "rehearsal@example.com", **(env or {})}
        return subprocess.run(["git", "-c", "protocol.allow=never", "-c", "protocol.file.allow=always", *argv], cwd=cwd,
                              env=clean, check=True, timeout=GIT_TIMEOUT,
                              input=stdin, capture_output=True, text=True).stdout.strip()


def make_fork(root, upstream, commit):
    """A disposable private fork at root/private-fork.git: upstream's commit, plus one private commit adding the
    fork's engineer checks. Its URL and head. The commit is built with plumbing in the bare fork (hash-object,
    update-index on a private index, write-tree, commit-tree): nothing is checked out or written through a tree the
    candidate supplies, and an upstream link or submodule on a private path is refused."""
    fork = root / "private-fork.git"
    git("init", "--quiet", "--bare", "--initial-branch=main", str(fork))
    bare = ("--git-dir", str(fork))
    git(*bare, "fetch", "--quiet", upstream, f"{commit}:refs/heads/main")
    for path in ("PRIVATE-FORK.md", ".subspace", *PRIVATE_FILES):
        for row in git(*bare, "ls-tree", commit, "--", path).splitlines():
            mode = row.split(" ", 1)[0]
            if mode not in ("040000", "100644", "100755"):
                raise ValueError(f"the upstream commit has {path} as mode {mode}, not a file or directory")
    index = {"GIT_INDEX_FILE": str(root / "private-fork.index")}
    git(*bare, "read-tree", commit, env=index)
    for path, text in PRIVATE_FILES.items():
        blob = git(*bare, "hash-object", "-w", "--stdin", stdin=text)
        git(*bare, "update-index", "--add", "--cacheinfo", f"100644,{blob},{path}", env=index)
    tree = git(*bare, "write-tree", env=index)
    os.unlink(index["GIT_INDEX_FILE"])
    head = git(*bare, "commit-tree", tree, "-p", commit, "-m", "chore: private fork change for the handoff rehearsal")
    git(*bare, "update-ref", "refs/heads/main", head, commit)
    return fork.as_uri(), head


def fork_base(args, fork, head, settings):
    """The fork's installed base: the private head, incorporating the installed upstream commit."""
    return {"components": {
        "subspace": {"repository": fork, "commit": head, "release": "", "incorporatedUpstream": args.installed[0],
                     "branch": "main"},
        "stargate": {"repository": args.stargate_repo, "commit": args.installed[1], "release": args.stargate_release},
    }, "forks": {"subspace": fork}, "settingsDigest": settings}


def review(local, repository):
    """The pull request lifecycle's stand-in: run the fork's checks on each open pull request, as CI, then merge it
    if they passed. Each pull request's number, CI conclusion and merged commit."""
    reviewed = []
    for pull in local.pulls(repository):
        if pull["state"] == "open":
            run = local.run_ci(repository, pull["number"])
            merged = local.merge(repository, pull["number"]) if run["conclusion"] == "success" else None
            reviewed.append({"number": pull["number"], "ci": run["conclusion"], "merged": merged})
    return reviewed


def label(args):
    from engineer_rehearse_update import synthetic_tag

    return {**LABEL, "syntheticReleaseTag": synthetic_tag(args)}


class Engineer:
    """The update unit's identity: the Engineer's uid, its primary gid and exactly its initgroups plus the check
    group, nothing inherited from root."""

    def __init__(self):
        import grp
        import pwd

        from engineer_model import ENGINEER_CHECK_GROUP, ENGINEER_USER

        account, check = pwd.getpwnam(ENGINEER_USER), grp.getgrnam(ENGINEER_CHECK_GROUP).gr_gid
        self.name, self.uid, self.gid = ENGINEER_USER, account.pw_uid, account.pw_gid
        self.groups = sorted({*os.getgrouplist(ENGINEER_USER, account.pw_gid), check})

    def own(self, state):
        """Hand the state directory (fresh_state's) to the Engineer, as its home is in production."""
        for top, directories, files in os.walk(state):
            for name in (top, *(os.path.join(top, entry) for entry in (*directories, *files))):
                os.lchown(name, self.uid, self.gid)

    def become(self):
        os.setgroups(self.groups)
        os.setgid(self.gid)
        os.setuid(self.uid)
        if (os.getuid(), os.geteuid(), os.getgid(), os.getegid()) != (self.uid, self.uid, self.gid, self.gid):
            raise RuntimeError(f"could not become {self.name}")
        require_sudo(self.name)


def require_sudo(name, run=None):
    """Production escalates checks and privileged commands through sudo -n: refuse a guest without that rule."""
    import subprocess

    from engineer_model import SUDO

    def check(argv):
        return subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              timeout=30, env={"PATH": "/usr/bin:/bin"}).returncode

    run = run or check
    if run([*SUDO, "-l"]) != 0:
        raise RuntimeError(f"{name} has no usable sudo rule (sudo -n -l failed); the rehearsal keeps no root path "
                           f"for its checks: {NEEDS}")


def as_engineer(engineer, state, work):
    """work() in a forked child as the Engineer (or, with engineer None, as the caller), with UMask 0077 and the
    unit's PATH, working in state, holding no descriptor of root's but 0, 1, 2 and its result file, in a process
    group of its own. Its JSON result; a child that fails raises RuntimeError. If the parent is interrupted or fails
    while it waits, it kills the child's process group and reaps the child before it re-raises, so the acceptance
    lock is released only once the child has exited. SIGINT, SIGTERM and SIGHUP stay blocked from before the fork
    until the parent is inside that guarantee, and in the child until it has its own group and descriptors. While
    the parent waits, those signals only record themselves and kill the child's group: no handler raises, so nothing
    escapes between the first signal and the kill. After the child exits, zero or not, its group is killed while the
    exited child still holds its id, then the child is reaped; a recorded signal is raised only after that. The
    handlers kill only while the child is live: that flag is cleared with stop signals blocked immediately before
    every reap, so no handler can signal a reaped (and perhaps reused) pid or group. The parent is a child subreaper
    from before the fork (it refuses to run if it cannot be), so a descendant that leaves the group, such as one
    double-forked into its own session, is re-parented to it; teardown kills and reaps every descendant until none
    is left before this returns or raises, so the caller releases the acceptance lock only after complete
    teardown."""
    import tempfile

    # A descendant can inherit the writer. Waiting for pipe EOF would prevent its own teardown.
    with tempfile.TemporaryFile() as result:
        return run_child(engineer, state, work, result)


def run_child(engineer, state, work, result):
    import json
    import resource
    import signal
    import traceback

    from engineer_model import ENGINEER_PATH

    if not subreaper(True):
        raise RuntimeError(f"the rehearsal cannot make itself a child subreaper (PR_SET_CHILD_SUBREAPER) or list its "
                           f"children (/proc/self/task/*/children), so it cannot tear the planner down: {NEEDS}")
    previous = signal.pthread_sigmask(signal.SIG_BLOCK, [getattr(signal, name) for name in STOP_SIGNALS])
    try:
        write = result.fileno()
        pid = os.fork()
    except BaseException:
        signal.pthread_sigmask(signal.SIG_SETMASK, previous)
        subreaper(False)
        raise
    if pid == 0:
        code = 1
        try:
            os.setpgid(0, 0)
            with open(os.devnull, "wb") as sink:
                os.dup2(sink.fileno(), 1)
                os.dup2(sink.fileno(), 2)
            limit = resource.getrlimit(resource.RLIMIT_NOFILE)[0]
            os.closerange(3, write)  # the acceptance lock, the evidence and anything else root holds
            os.closerange(write + 1, limit if limit != resource.RLIM_INFINITY else 1 << 20)
            signal.pthread_sigmask(signal.SIG_SETMASK, previous)
            os.umask(0o077)
            if engineer is not None:
                engineer.become()
            os.chdir(state)
            os.environ.update({"PATH": ENGINEER_PATH, "HOME": str(state)})
            data = json.dumps(work()).encode()
            result.write(data)
            result.flush()
            code = 0
        except BaseException:
            result.seek(0)
            result.truncate()
            result.write(traceback.format_exc().encode())
            result.flush()
        finally:
            os._exit(code)
    recorded, handlers, live = [], {}, [True]
    stopping = [getattr(signal, name) for name in STOP_SIGNALS]

    def record(number, _frame):
        if live[0] and not recorded:
            kill_group(pid)
        recorded.append(number)

    def gone():  # called with stop signals blocked, immediately before a reap
        live[0] = False

    try:
        for name in STOP_SIGNALS:
            handlers[getattr(signal, name)] = signal.signal(getattr(signal, name), record)
        try:
            os.setpgid(pid, pid)  # as the child does itself, whichever runs first
        except OSError:
            pass  # it already has, or has already exited
        signal.pthread_sigmask(signal.SIG_SETMASK, previous)  # a pending stop signal is recorded here
        os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)  # exited, not yet reaped: its id is still its own
        signal.pthread_sigmask(signal.SIG_BLOCK, stopping)
        status = teardown(pid, gone)  # zero exit or not
        code = os.waitstatus_to_exitcode(status) if status is not None else -1
    except BaseException:
        stop(pid, gone)
        raise
    finally:
        signal.pthread_sigmask(signal.SIG_BLOCK, stopping)
        for number, handler in handlers.items():
            signal.signal(number, handler)
        subreaper(False)
        signal.pthread_sigmask(signal.SIG_SETMASK, previous)
    if recorded:
        raise KeyboardInterrupt(f"stopped by signal {recorded[0]}, once the planner child was reaped")
    result.seek(0)
    data = result.read()
    if code != 0 or not data:
        raise RuntimeError(f"the planner run as {engineer.name if engineer else 'the caller'} failed (exit {code}); "
                           f"{NEEDS}\n{data.decode(errors='replace')}")
    return json.loads(data)


STOP_SIGNALS = ("SIGINT", "SIGTERM", "SIGHUP")  # blocked across the fork; resolved with signal at use


def kill_group(pid):
    """SIGKILL the child's process group and the child itself (which may not have its own group yet), ignoring
    either that is already gone."""
    import signal

    for kill in (os.killpg, os.kill):
        try:
            kill(pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass


def subreaper(on):
    """Make this process a child subreaper (PR_SET_CHILD_SUBREAPER, prctl 36), or stop being one. Whether that
    worked and this kernel lists each task's children (/proc/self/task/*/children), which teardown needs."""
    import ctypes

    try:
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.prctl(36, 1 if on else 0, 0, 0, 0) != 0:
            return False
    except (AttributeError, OSError):
        return False
    return not on or os.path.exists(f"/proc/self/task/{os.getpid()}/children")


def children(pid="self"):
    """The direct children of pid (every task's), from /proc; [] for one that is gone."""
    found = []
    try:
        tasks = os.listdir(f"/proc/{pid}/task")
    except OSError:
        return found
    for task in tasks:
        try:
            with open(f"/proc/{pid}/task/{task}/children") as listed:
                found.extend(int(child) for child in listed.read().split())
        except OSError:
            pass
    return found


def descendants():
    """Every descendant of this process listed now, children first."""
    found, queue = [], children()
    while queue:
        pid = queue.pop(0)
        if pid not in found:
            found.append(pid)
            queue.extend(children(pid))
    return found


def teardown(pid, gone, passes=10_000):
    """With stop signals blocked: kill the planner's group, clear the live flag (gone) before the first reap, then
    kill every listed descendant and reap this process's children, by pid, until none is listed. The planner's wait
    status, or None if something else reaped it. Only children are reaped, by pid, so no other wait is taken."""
    import signal

    kill_group(pid)
    gone()
    status = None
    for _ in range(passes):
        direct = children()
        if not direct:
            return status
        for descendant in descendants():
            try:
                os.kill(descendant, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
        for child in direct:
            while True:
                try:
                    _, found = os.waitpid(child, 0)
                except InterruptedError:
                    continue
                except ChildProcessError:
                    break
                if child == pid:
                    status = found
                break
    raise RuntimeError("the planner's descendants could not all be torn down")


def stop(pid, gone=lambda: None):
    """Tear the planner down (teardown) with stop signals blocked throughout, so a second one surfaces only once
    every descendant is reaped."""
    import signal

    previous = signal.pthread_sigmask(signal.SIG_BLOCK, [getattr(signal, name) for name in STOP_SIGNALS])
    try:
        teardown(pid, gone)
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, previous)


def engineer_identity():
    """The Engineer, who must own the mirrors and be able to reach the state directory."""
    try:
        return Engineer()
    except KeyError as error:
        sys.exit(f"engineer-rehearse-handoff: the guest has no Engineer account or check group ({error}): {NEEDS}")


def reaches(identity, path):
    """Whether identity can search path's directory (owner, group or other execute bit, as the kernel picks)."""
    info = os.stat(path)
    bit = 0o100 if info.st_uid == identity.uid else 0o010 if info.st_gid in identity.groups else 0o001
    return bool(info.st_mode & bit)


def fresh_state(parent, identity):
    """A fresh state directory for the Engineer in a fresh, dedicated, root-owned directory that root makes
    traversable (0711) itself. The caller's --state parent is never changed: one that root must make, it makes
    0711; one that exists must already let the Engineer through, every directory from / down, or it is refused."""
    from pathlib import Path

    from engineer_evidence import Failure
    from engineer_rehearse_update import anchored_mkdtemp

    if not os.path.lexists(parent):
        parent.mkdir(mode=0o711, parents=True)
        os.chmod(parent, 0o711)  # made here, so its mode is root's to choose despite the umask
    info = os.lstat(parent)
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
        raise Failure(f"--state {parent} must be a directory, not a link")
    for depth in range(len(parent.parts)):
        part = Path(*parent.parts[:depth + 1])
        if not reaches(identity, part):
            raise Failure(f"--state {parent}: {identity.name} cannot traverse {part}, and the rehearsal does not "
                          "change the mode of a directory it did not make: name a --state it can reach, or a new "
                          "path for the rehearsal to make")
    dedicated = anchored_mkdtemp(parent, "handoff-")
    os.chmod(dedicated, 0o711)
    state = dedicated / "state"
    state.mkdir(mode=0o700)
    return state


def require_owned_mirrors(args, owner):
    """Refuse, before anything changes, a mirror that is not a file:// repository owned by the Engineer: Git, run as
    the Engineer with no trust override, would refuse it later."""
    from pathlib import Path
    from urllib.parse import unquote, urlsplit

    name, uid = owner.name, owner.uid
    for option, repo in (("--subspace-repo", args.subspace_repo), ("--stargate-repo", args.stargate_repo)):
        try:
            parts = urlsplit(repo)
        except ValueError:
            sys.exit(f"engineer-rehearse-handoff: invalid {option} mirror: {NEEDS}")
        # Literally file://: Git reads file:/path as scp-style host:path, over ssh.
        if not repo.startswith("file://") or parts.scheme != "file" or parts.netloc not in ("", "localhost"):
            sys.exit(f"engineer-rehearse-handoff: {option} must be a file:// mirror owned by {name}: {NEEDS}")
        path = Path(unquote(parts.path))
        for directory in (path, *([path / ".git"] if os.path.lexists(path / ".git") else [])):
            try:
                info = os.lstat(directory)
            except (OSError, ValueError):
                sys.exit(f"engineer-rehearse-handoff: the {option} mirror is missing: {NEEDS}")
            if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode) or info.st_uid != uid:
                sys.exit(f"engineer-rehearse-handoff: the {option} mirror must be a directory owned by {name} "
                         f"(uid {uid}), not uid {info.st_uid}: {NEEDS}")


def handoff(args, state, *, cache_for, check_runner, check_group, verify_scratch, clock, engineer):
    """Hand the fresh state to the Engineer, then, as the Engineer, make the fork and the local forge and run the
    planner until integrate:subspace settles: the evidence."""
    # Everything the child runs is imported here, by root: the Engineer need not read the source archive.
    import engineer_integrate, engineer_inventory_fixture, engineer_plans, engineer_rehearse_update  # noqa: F401
    import engineer_update_runner, engineer_updates, git_source, sqlite3, unittest.mock  # noqa: F401
    from engineer_update_fixture import LocalForge, LocalTransport

    def engineer_part():
        path, head = make_fork(state, args.subspace_repo, args.installed[0])
        # The fork keeps its logical GitHub URL everywhere the planner and forge see it; only the Git runner
        # serves that URL from the local bare repository (served_from).
        local = LocalForge(state / "forge", {FORK_URL: state / "private-fork.git"})
        transport = LocalTransport(local, FORK_URL)
        return plan(args, state, FORK_URL, head, local, transport, path, cache_for=cache_for,
                    check_runner=check_runner, check_group=check_group, verify_scratch=verify_scratch, clock=clock)

    if engineer is not None:
        engineer.own(state)
    return as_engineer(engineer, state, engineer_part)


def served_from(runner, url, path):
    """runner, with url (the fork's logical GitHub URL) replaced by the local bare fork at path in every Git
    argument: the stand-in transport. The URL the planner records and the integrator checks stays url. Any other
    network URL in a Git argument is refused before Git starts, so the rehearsal never reaches a network."""
    from engineer_repository_lease import FetchError

    def serve(argv, *rest, **kwargs):
        served = [path if arg == url else arg for arg in argv]
        if any("://" in arg and arg.split("://", 1)[0].lower() not in ("file",) for arg in served):
            raise FetchError("the handoff rehearsal serves only its fork's URL locally and reaches no network")
        return runner(served, *rest, **kwargs)

    return serve


def plan(args, state, fork, head, local, transport, path, *, cache_for, check_runner, check_group, verify_scratch, clock):
    """The Engineer's part: the planner, from release resolution through integrate, and the fork's refs."""
    from contextlib import ExitStack, closing
    from dataclasses import replace
    import sqlite3

    from engineer_integrate import Integrator
    from engineer_inventory_fixture import GitTagCatalogue
    from engineer_plans import digest
    from engineer_rehearse_update import mirror_resolve, plan_evidence
    import engineer_update_runner as runner
    from engineer_updates import Baseline, Outcome, check

    # transport: the real Forge client over the local forge, with a synthetic token; it never reaches a network.
    found, reviews, results, summary = [], [], [], {}
    with ExitStack() as stack, closing(sqlite3.connect(state / "engineer.sqlite3")) as db:
        work = stack.enter_context(verify_scratch.scratch.tempdir("engineer-update-"))  # as check_installation
        (work / "sources").mkdir(mode=0o700)
        cache = cache_for(work / "sources", served_from(transport.runner, fork, path))
        production = runner.Production(cache, None, None, verify_scratch.scratch, state, SCOPE, catalogue=None,
                                       forge_resolver=lambda _repository: transport, check_group=check_group,
                                       check_runner=check_runner,
                                       integrate_step=lambda *a, **k: Integrator(*a, **k, verify_scratch=verify_scratch))
        stop = Outcome.blocked({"action": "the handoff rehearsal ends after integrate"}, operator=False)
        steps = replace(production.steps(), resolve=mirror_resolve(cache, args, GitTagCatalogue(cache), found),
                        effective=lambda *_: stop, deploy_repo=None)
        base = fork_base(args, fork, head, digest({"handoff": True}))
        now = clock()
        for _ in range(RUNS):
            result = check(db, steps, scope=SCOPE, baseline=Baseline.fixed(base), state_dir=state,
                           clock=lambda: now)
            results.append(result)
            reviews.extend(review(local, fork))
            summary = plan_evidence(db, result.get("plan"), label(args))
            if integrate_step(summary).get("state") in ("done", "failed", "blocked"):
                break
            now += 3600  # past any wait the integrate step set
    refs = git("for-each-ref", "--format=%(refname) %(objectname)", cwd=state / "private-fork.git").splitlines()
    return {**summary, "fork": {"repository": fork, "head": head, "refs": refs}, "pulls": local.pulls(fork),
            "reviews": reviews, "resolutions": found, "runs": results}


def disagreements(summary):
    """Why the handoff did not complete, or []: integrate:subspace done, the fork's one pull request's last CI run a
    success, that pull request merged, and one merged commit everywhere: the pull request's merge commit, the fork's
    main and integrate's selected (merged) commit."""
    integrate = integrate_step(summary)
    if integrate.get("state") != "done":
        return [f"integrate ended {integrate.get('state') or 'without a step'}, not done"]
    pulls = summary.get("pulls") or []
    if len(pulls) != 1:
        return [f"the fork has {len(pulls)} pull requests, not one"]
    pull, found = pulls[0], []
    runs = pull.get("ci") or []
    if not runs or runs[-1].get("conclusion") != "success":
        found.append(f"ci: the pull request's last CI run is {runs[-1].get('conclusion') if runs else 'missing'}, "
                     "not success")
    if pull.get("state") != "merged":
        found.append(f"merged: the pull request is {pull.get('state')}, not merged")
    main = next((line.split(" ", 1)[1] for line in (summary.get("fork") or {}).get("refs", [])
                 if line.startswith("refs/heads/main ")), None)
    selected = (integrate.get("result") or {}).get("mergedCommit")
    commits = {"merge commit": pull.get("merge_commit_sha"), "fork main": main, "selected": selected}
    if len(set(commits.values())) != 1 or None in commits.values():
        from collections import Counter

        agreed = Counter(value for value in commits.values() if value).most_common(1)
        agreed = agreed[0][0] if agreed and agreed[0][1] > 1 else None
        odd = [name for name, value in commits.items() if value is None or value != agreed]
        found.append(f"{' and '.join(odd)} disagree: " + ", ".join(f"{name} {value}" for name, value in commits.items()))
    return found


def integrate_step(summary):
    return next((step for step in summary.get("steps", []) if step["name"] == "integrate:subspace"), {})


def handoff_specs():
    """The handoff's closed shareable projection: inputs, handoff.json and the summary line."""
    from engineer_rehearse_update import (COMMITS, COUNT, FLAG, INTEGER, NAME, RESOLUTIONS, SECONDS, SHA, STEPS,
                                          label_spec, optional)

    label = label_spec(LABEL)
    inputs = {"rehearsal": label, "installed": COMMITS, "candidate": COMMITS,
              "syntheticReleaseTag": label["syntheticReleaseTag"]}
    integrate = {"state": optional(NAME), "attempts": optional(COUNT), "mergedCommit": optional(SHA),
                 "testedHead": optional(SHA), "upstreamBase": optional(SHA), "incorporatedUpstream": optional(SHA),
                 "intendedUpstream": optional(SHA), "pullRequest": optional(COUNT), "repairs": optional(COUNT),
                 "incorporationVerified": optional(FLAG), "testedTreeMatches": optional(FLAG),
                 "checks": [{"run": COUNT, "failed": COUNT}]}
    ci = {"conclusion": NAME, "head": optional(SHA),
          "checks": [{"name": NAME, "exitCode": optional(INTEGER), "durationSeconds": optional(SECONDS)}]}
    pull = {"number": COUNT, "state": NAME, "mergeCommit": optional(SHA), "testedHead": optional(SHA), "ci": [ci]}
    shared = {"rehearsal": label, "plan": optional(COUNT), "state": optional(NAME), "steps": STEPS,
              "integrate": integrate, "pulls": [pull],
              "reviews": [{"number": COUNT, "ci": NAME, "merged": optional(SHA)}],
              "fork": {"head": SHA, "main": optional(SHA)}, "resolutions": RESOLUTIONS, "runs": COUNT,
              "checksPassed": COUNT, "checksRun": COUNT}
    line = {"rehearsal": label, "plan": optional(COUNT), "integrate": optional(NAME), "pulls": COUNT,
            "mergedCommit": optional(SHA)}
    return inputs, shared, line


def shared_handoff(summary):
    """handoff.json's projection of the internal summary: names, states, counts and commit SHAs."""
    from engineer_rehearse_update import shared_resolutions, shared_steps

    integrate = integrate_step(summary)
    result = integrate.get("result") or {}
    keys = ("mergedCommit", "testedHead", "upstreamBase", "incorporatedUpstream", "intendedUpstream", "pullRequest",
            "repairs", "incorporationVerified", "testedTreeMatches")
    main = next((line.split(" ", 1)[1] for line in (summary.get("fork") or {}).get("refs", [])
                 if line.startswith("refs/heads/main ")), None)
    pulls = [{"number": pull.get("number"), "state": pull.get("state"), "mergeCommit": pull.get("merge_commit_sha"),
              "testedHead": pull.get("tested_head"),
              "ci": [{"conclusion": run.get("conclusion"), "head": run.get("head"),
                      "checks": [{"name": item.get("name"), "exitCode": item.get("exitCode"),
                                  "durationSeconds": item.get("durationSeconds")} for item in run.get("checks") or []]}
                     for run in pull.get("ci") or []]} for pull in summary.get("pulls") or []]
    checks = [item for pull in pulls for run in pull["ci"] for item in run["checks"]]
    return {"rehearsal": summary.get("rehearsal"), "plan": summary.get("plan"), "state": summary.get("state"),
            "steps": shared_steps(summary),
            "integrate": {"state": integrate.get("state"), "attempts": integrate.get("attempts"),
                          **{key: result.get(key) for key in keys if key in result},
                          "checks": [{"run": item.get("run"), "failed": item.get("failed")}
                                     for item in result.get("checks") or []]},
            "pulls": pulls, "reviews": [{"number": item.get("number"), "ci": item.get("ci"), "merged": item.get("merged")}
                                        for item in summary.get("reviews") or []],
            "fork": {"head": (summary.get("fork") or {}).get("head"), "main": main},
            "resolutions": shared_resolutions(summary.get("resolutions") or []), "runs": len(summary.get("runs") or []),
            "checksPassed": sum(1 for item in checks if item["exitCode"] == 0), "checksRun": len(checks)}


def rehearse(args, *, run, clock, prepare, owner=engineer_identity):
    """Prove the VM disposable, then rehearse the handoff under the acceptance lock into an Evidence."""
    import json

    from engineer_acceptance import acceptance_lock
    from engineer_acceptance_update import require_disposable
    from engineer_evidence import Evidence, Failure, interrupt_on_termination
    from engineer_rehearse_update import (VERSIONS, check, closed, refuse_credentials, refuse_used_state,
                                          require_engineer_scratch, require_state_chain, share, synthetic_tag,
                                          versions)

    if not args.yes:
        sys.exit("engineer-rehearse-handoff: the rehearsal changes the VM: pass --yes")
    refuse_credentials(args, "engineer-rehearse-handoff")
    require_state_chain(args.state, "engineer-rehearse-handoff")
    require_engineer_scratch(args.scratch, "engineer-rehearse-handoff")
    identity = owner()
    require_owned_mirrors(args, identity)
    try:
        require_disposable(args.marker)
        with interrupt_on_termination(), acceptance_lock(args.lock), \
                Evidence(args.out, "rehearse-handoff", run, clock) as evidence:
            inputs_spec, handoff_spec, line_spec = handoff_specs()
            commits = {"installed": dict(zip(("subspace", "stargate"), args.installed)),
                       "candidate": dict(zip(("subspace", "stargate"), args.candidate))}
            with check(evidence, "inputs"):
                share(evidence, "inputs.json",
                      {"rehearsal": label(args), **commits, "syntheticReleaseTag": synthetic_tag(args)}, inputs_spec,
                      {"rehearsal": label(args), "subspaceRepository": args.subspace_repo,
                       "stargateRepository": args.stargate_repo, **commits, "syntheticReleaseTag": synthetic_tag(args)})
                tools = versions(evidence.run)
                share(evidence, "versions.json", tools, VERSIONS, tools)
            with check(evidence, "state"):
                state = fresh_state(args.state, identity)
                refuse_used_state(state)
            with check(evidence, "handoff"):
                summary = handoff(args, state, **prepare(args, state))
                share(evidence, "handoff.json", shared_handoff(summary), handoff_spec, summary)
            with check(evidence, "verify"):
                integrate, found = integrate_step(summary), disagreements(summary)
                if found:
                    raise Failure("the handoff did not complete: " + "; ".join(found))
                line = {"rehearsal": label(args), "plan": summary["plan"], "integrate": integrate["state"],
                        "pulls": len(summary["pulls"]), "mergedCommit": (integrate.get("result") or {}).get("mergedCommit")}
                closed(line, line_spec, "summary")
            print(json.dumps(line, sort_keys=True))
        return int(bool(evidence.failures))
    except Failure as error:
        print(f"engineer-rehearse-handoff: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("engineer-rehearse-handoff: interrupted", file=sys.stderr)
        return 1


def guest(args, state):
    """What a guest supplies: the Engineer (identity and update scratch), Production's own check runner, the check
    group and a mirror-only cache."""
    import time

    try:
        engineer = Engineer()
    except KeyError as error:
        raise LookupError(f"the guest has no Engineer account or check group ({error}): {NEEDS}") from None
    from engineer_model import check_group_id
    from engineer_scratch import bounded_scratch
    from engineer_source_cache import SourceCache

    scratch = bounded_scratch(args.scratch, state)

    def verify(_path, _state):
        return scratch

    verify.scratch = scratch
    return {"cache_for": lambda root, launch: SourceCache(root, launch, schemes=("https", "file"), temporary=True),
            "check_runner": None,  # Production's own: run_check under the Engineer's supervisor
            "check_group": check_group_id(), "verify_scratch": verify, "clock": time.time, "engineer": engineer}


def main(argv=None):
    repo = guard(sys.argv[0] if __name__ == "__main__" else __file__)
    import time

    sys.path[:0] = [os.path.join(repo, "subspace-installer/lib"), os.path.join(repo, "subspace-installer/tests")]
    from engineer_acceptance import command
    from engineer_rehearse_update import parser

    return rehearse(parser(handoff=True, description=__doc__).parse_args(argv), run=command, clock=time.monotonic, prepare=guest)


if __name__ == "__main__":
    sys.exit(main())
