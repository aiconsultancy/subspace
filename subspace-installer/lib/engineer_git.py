"""Run commands, and Git on repositories other accounts own, without letting those accounts run code as the Engineer.

HEAD and refs are read without Git, through engineer_trust.py. Git itself runs only through git(): on an explicit
--git-dir, with a minimal environment, no system or global config, no attributes file, fsmonitor, hooks or
optional locks. Git never reads a repository's own config, which its owner could make run a program (a clean
filter, say) as the Engineer: read_repository() runs Git on the repository's objects through a throwaway bare
repository the Engineer makes. Local changes are found by hashing the work tree's raw bytes against the blobs of the
commit HEAD names, so neither the owner's index (assume-unchanged or skip-worktree flags, cached stat data) nor any
.gitattributes conversion is involved; with certify, everything the comparison walks and hashes must be changeable by
the trusted accounts alone, and it must cover everything the work tree can load from the commit: no submodule, and
no tracked link but one to a file the same pass verified. Git failure diagnostics report only the exit status.
"""

from collections import namedtuple
from contextlib import contextmanager, suppress
from contextvars import ContextVar
from itertools import dropwhile
import hashlib
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import tempfile
import threading
import time
from types import MappingProxyType

from engineer_paths import Parent, parent, path_only
from engineer_trust import (DIRECTORY, FILE, MAX_JSON, MAX_LINE_FILE, read_trusted, refusal, untrusted_directory,
                            untrusted_path)
from fleet_validate import COMMIT_SHA

# Every Git process: no prompts or system or global config. Git is always given --git-dir, so it never searches
# parent directories and GIT_CEILING_DIRECTORIES is not set.
GIT_ENV = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": os.devnull, "LC_ALL": "C", "GIT_TERMINAL_PROMPT": "0",
           "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull}
GIT_SAFE = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.attributesFile=/dev/null",
            "-c", "core.untrackedCache=false"]
NO_TRANSPORT = (("protocol.allow", "never"),)
# Git on another account's objects: no transport, and no commit-graph, which it would otherwise read and trust.
ISOLATED = (*NO_TRANSPORT, ("core.commitGraph", "false"))
# The environment for Git that must read the original commits: no replace refs, and a graft file that cannot exist
# (a path under the null device), so no info/grafts applies in any Git directory Git might use.
ORIGINAL_OBJECTS = MappingProxyType({"GIT_NO_REPLACE_OBJECTS": "1", "GIT_GRAFT_FILE": f"{os.devnull}/grafts"})
# What Git reads in an object directory besides the objects themselves: loose object directories, pack/ (packs,
# their indexes, a multi-pack-index) and info/ (commit-graphs, alternates).
LOOSE_DIRECTORY = re.compile(r"[0-9a-f]{2}")
REF_PART = re.compile("[A-Za-z0-9_-][A-Za-z0-9._-]*")
# The largest file blob() reads from a repository.
MAX_BLOB = MAX_JSON
GIT_TIMEOUT = 120
# The tree modes of a regular file, plain or executable.
REGULAR = ("100644", "100755")
FILE_MODES = {"100644": 0o644, "100755": 0o755}  # a regular file's Git mode, and the permissions it is written with

# A checkout's HEAD and its local changes: local_changes is None when unknown; why explains unknowns.
Head = namedtuple("Head", "commit local_changes why")
WorktreeBlob = namedtuple("WorktreeBlob", "mode oid target", defaults=(None, None, None))


class Uncertified(Exception):
    """A checkout path is untrusted or could not be measured completely."""


class ChangedDuringMeasurement(Exception):
    """A file's size changed while it was being hashed, leaving no complete sample."""


class Result(namedtuple("Result", "returncode stdout stderr", defaults=("", ""))):
    ok = property(lambda self: self.returncode == 0)


class Terminated(SystemExit):
    """SIGTERM during a grouped command, propagated once the group is stopped or quarantined."""


class GroupUncertain(RuntimeError):
    """The process group did not disappear within the cleanup bound."""

    def __init__(self, pgid):
        super().__init__("the Git process group did not stop within the cleanup limit")
        self.pgid = pgid
        self.pending_signal = None


GROUP_STOP_SECONDS = 5


def group_exists(pgid):
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass  # The group exists even if we cannot signal it.
    return True


def wait_group(child):
    deadline = time.monotonic() + GROUP_STOP_SECONDS
    while True:
        child.poll()  # Reap the leader even if the bounded pipe drain did not finish.
        if not group_exists(child.pid):
            return
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise GroupUncertain(child.pid)
        time.sleep(min(.02, remaining))


def run_group(args, env, timeout, umask):
    """Keep a Git command and its helpers in one group until cleanup is complete: on a timeout, an error or
    SIGTERM to this process (Terminated), the whole group is killed and waited for before the exception goes on. The
    group's own session never sees a signal sent to this process, so a default SIGTERM would leave it running after
    the caller's lock had gone with this process."""
    handled = threading.current_thread() is threading.main_thread()
    pending = None
    child = None
    killed = False
    uncertain = None

    def kill_group(process):
        nonlocal killed
        if process is not None and not killed:
            killed = True
            # A helper can still hold the pipes even after Git exits. Kill the group, not Git.
            with suppress(ProcessLookupError, PermissionError):
                os.killpg(process.pid, signal.SIGKILL)

    def record(signum, _frame):
        nonlocal pending
        pending = signum
        kill_group(child)

    # Popen can already have spawned a child even though it has yet to return its handle to Python.
    previous = signal.signal(signal.SIGTERM, record) if handled else None
    try:
        child = subprocess.Popen(args, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL,
                                 umask=umask, start_new_session=True)
        try:
            if pending is not None:
                kill_group(child)
            stdout, stderr = child.communicate(timeout=timeout)
            return subprocess.CompletedProcess(args, child.returncode, stdout, stderr)
        except BaseException:
            kill_group(child)
            with suppress(subprocess.TimeoutExpired):
                child.communicate(timeout=5)  # Drain the group's pipes unless a process outside it holds them.
            raise
        finally:
            leader, child = child, None  # Late SIGTERM must not signal a reused process group.
            try:
                # EOF and even a reaped leader don't prove that helpers have left the group.
                if group_exists(leader.pid):
                    kill_group(leader)
                    wait_group(leader)
            finally:
                leader.stdout.close()
                leader.stderr.close()
    except GroupUncertain as error:
        uncertain = error
        raise
    finally:
        if handled:
            signal.signal(signal.SIGTERM, previous)
        if pending is not None:
            if uncertain is None:
                raise Terminated(128 + pending) from None
            uncertain.pending_signal = pending


def run(args, env=None, timeout=GIT_TIMEOUT, binary=False, umask=-1, *, grouped=False):
    """Run a command without a shell or input; launch errors and timeouts are failed Results. With binary, stdout
    is bytes, as Git wrote them."""
    try:
        if grouped:
            done = run_group(list(args), env, timeout, umask)
        else:
            done = subprocess.run(list(args), env=env, capture_output=True, timeout=timeout, stdin=subprocess.DEVNULL,
                                  umask=umask)
    except FileNotFoundError:
        return Result(127, "", f"{args[0]} is not installed")
    except OSError as error:
        return Result(126, "", f"could not run {args[0]}: {error.strerror or type(error).__name__}")
    except subprocess.TimeoutExpired:
        return Result(124, "", f"{args[0]} timed out after {timeout}s")
    stdout = done.stdout if binary else done.stdout.decode("utf-8", "replace")
    return Result(done.returncode, stdout, done.stderr.decode("utf-8", "replace"))


_transfers = ContextVar("transfer_deadline", default=None)


@contextmanager
def transfer_budget(seconds, retry, *, clock=time.monotonic):
    """Limit Git transfers for this synchronous invocation only. Local reads and cleanup stay available."""
    token = _transfers.set((clock() + seconds, clock, retry))
    try:
        yield
    finally:
        _transfers.reset(token)


def git(runner, git_dir, *args, work_tree=None, config=(), env=None, binary=False, umask=-1, grouped=False, timeout=GIT_TIMEOUT):
    """The one way the Engineer runs Git: on exactly git_dir (and work_tree), hardened, with GIT_ENV and env, plus
    the caller's (key, value) config pairs, such as a fetch cache's transport allow-list. binary asks the runner for
    stdout as bytes, umask sets the child's mask (-1 keeps this process's); grouped, for cache commands, runs Git
    in its own process group, stopped whole on a timeout or SIGTERM. Nothing
    else opts in: the gateway's ExecStartPre runs under timeout --signal=KILL, which kills only its own group."""
    extra = [arg for key, value in config for arg in ("-c", f"{key}={value}")]
    tree = [f"--work-tree={work_tree}", "-c", f"safe.directory={work_tree}"] if work_tree else []
    command = ["git", "--no-optional-locks", f"--git-dir={git_dir}", "-c", f"safe.directory={git_dir}", *tree,
               *GIT_SAFE, *extra, *args]
    budget = _transfers.get() if args and args[0] in ("fetch", "ls-remote", "push", "clone") else None
    if budget:
        deadline, clock, retry = budget
        remaining = deadline - clock()
        if remaining <= 0:
            raise retry("Update transfer budget exhausted")
        timeout = min(timeout, remaining)
    result = runner(command, {**GIT_ENV, **(env or {})}, binary=binary, umask=umask, grouped=grouped, timeout=timeout)
    if budget and result.returncode == 124 and clock() >= deadline:
        raise retry("Update transfer budget exhausted")
    return result


def read_ref(gitdir, trusted):
    """(the commit HEAD names, why unknown) from HEAD, a loose ref or packed-refs, read without Git."""
    head, why = read_trusted(gitdir / "HEAD", trusted, MAX_LINE_FILE)
    head = (head or "").strip()
    if COMMIT_SHA.fullmatch(head):
        return head, None
    ref = head.removeprefix("ref: ")
    parts = ref.split("/")
    if why or ref == head or parts[0] != "refs" or len(parts) < 2 or not all(map(REF_PART.fullmatch, parts[1:])):
        return None, why or "HEAD names no commit"
    loose, why = read_trusted(gitdir / ref, trusted, MAX_LINE_FILE)
    if why:
        return None, why
    if loose is not None:
        return (loose.strip(), None) if COMMIT_SHA.fullmatch(loose.strip()) else (None, f"{ref} names no commit")
    packed, why = read_trusted(gitdir / "packed-refs", trusted)
    for line in (packed or "").splitlines():
        commit, _, name = line.partition(" ")
        if name == ref and COMMIT_SHA.fullmatch(commit):
            return commit, None
    return None, why or "HEAD names no commit"


def untrusted_objects(objects, trusted):
    """Why the object directory objects must not be read, or None: it, a loose object directory or the objects in it,
    pack/ or info/, or what those two hold (packs, their indexes, a multi-pack-index, commit-graphs), is something an
    untrusted account could change, or not a regular file where a file belongs."""
    return untrusted_directory(objects, trusted, lambda entry: 1 if LOOSE_DIRECTORY.fullmatch(entry) else
                               2 if entry in ("pack", "info") else None)


def locate(directory, trusted):
    """(gitdir, work tree or None, None) for a checkout or bare repository at directory, or (None, None, why) if
    it is refused. Everything Git will read must be changeable by trusted accounts alone: HEAD and the objects. A
    repository with alternates is refused. A .git that is a file or link (a linked worktree or submodule
    checkout) is refused, as is a Git directory with a commondir, which shares another repository's.

    Alternates are checked here, once, not again when Git runs: an alternates file added afterwards makes Git read
    another store. Only a trusted account can add one, since the walk refuses an object directory anyone else could
    change: root alone for a launch's certification (INSTALLER_OWNERS), and for a diagnostic read a trustedOwners
    account, which controls the repository's contents by definition and could write those objects directly."""
    root = Path(directory)
    why = untrusted_path(root, trusted)
    if why:
        return None, None, why
    dotgit = root / ".git"
    try:
        kind = os.lstat(dotgit).st_mode
    except FileNotFoundError:
        gitdir, tree = root, None
    except OSError as error:
        return None, None, f"{dotgit} cannot be inspected: {error.strerror or type(error).__name__}"
    else:
        if not stat.S_ISDIR(kind):
            return None, None, f"{dotgit} is a link or a file (a linked worktree), which is not read"
        gitdir, tree = dotgit, root
    if os.path.lexists(gitdir / "commondir"):
        return None, None, f"{gitdir} has a commondir (it shares another repository), which is not read"
    checks = [(gitdir, DIRECTORY), (gitdir / "HEAD", FILE)]
    why = next(filter(None, (untrusted_path(path, trusted, kind) for path, kind in checks)), None)
    why = why or untrusted_objects(gitdir / "objects", trusted)
    if not why and os.path.lexists(gitdir / "objects/info/alternates"):
        # Git would read the stores it names by path, which the walk above never approved.
        why = f"{gitdir / 'objects/info/alternates'} names other object stores, which are not read"
    return (None, None, why) if why else (gitdir, tree, None)


def object_id(kind, data):
    """The SHA-1 object ID of these bytes in Git's object format."""
    return hashlib.sha1(f"{kind} {len(data)}\0".encode("ascii") + data).hexdigest()


def verified_object(run_git, kind, oid):
    if not COMMIT_SHA.fullmatch(oid):
        return None
    size = run_git("cat-file", "-s", oid)
    length = size.stdout.strip() if size.ok else ""
    if not re.fullmatch(r"[0-9]{1,7}", length) or int(length) > MAX_BLOB:
        return None
    data = run_git("cat-file", kind, oid, binary=True)
    return data.stdout if data.ok and len(data.stdout) == int(length) and object_id(kind, data.stdout) == oid else None


def verified_tree(run_git, oid):
    raw = verified_object(run_git, "tree", oid)
    if raw is None:
        return None
    entries = {}
    position = 0
    while position < len(raw):
        end = raw.find(b"\0", position)
        if end < 0 or end + 21 > len(raw):
            return None
        mode, _, name = raw[position:end].partition(b" ")
        if not name or b"/" in name or name in entries or name in {b".", b".."}:
            return None
        position = end + 21
        entries[name] = (mode, raw[end + 1:position].hex())
    return entries


def subtree_id(run_git, commit, path, *, check=None):
    """Read a subtree's object ID only through the hashed commit and root tree; optionally verify its projection."""
    raw = verified_object(run_git, "commit", commit)
    root = re.fullmatch(rb"tree ([0-9a-f]{40})", raw.split(b"\n", 1)[0]) if raw else None
    tree = verified_tree(run_git, root[1].decode("ascii")) if root else None
    mode, oid = (tree or {}).get(path.encode("ascii"), (None, None))
    if mode == b"40000" and (check is None or check(run_git, oid)):
        return oid
    return None


def read_subtree(directory, trusted, runner, commit, path, *, check=None):
    """Read an exact commit's tree from trusted local objects, without loading the checkout's Git config."""
    gitdir, _, why = locate(directory, trusted)
    if why:
        return None
    try:
        with tempfile.TemporaryDirectory(prefix="engineer-git-") as temporary:
            scratch = Path(temporary) / "git"
            if not git(runner, scratch, "init", "--quiet", "--bare", "--template=").ok:
                return None

            def objects(*args, binary=False):
                return git(runner, scratch, *args, config=ISOLATED, binary=binary,
                           env={"GIT_OBJECT_DIRECTORY": str(gitdir / "objects"), **ORIGINAL_OBJECTS})

            return subtree_id(objects, commit, path, check=check)
    except OSError:
        return None


# One entry of a commit's listing: its mode, object ID, size and path. size is None both for a gitlink, which has
# none (ls-tree -l prints -), and for a blob whose size Git could not read (it prints BAD): blob() refuses both.
Entry = namedtuple("Entry", "mode oid size path")


def tree_entries(run_git, commit, paths=None):
    """(entries, error): the files `git ls-tree -r -l -z` lists in commit, or only those at paths (each a literal
    pathspec), with paths decoded losslessly."""
    if paths is not None and not paths:
        return [], None
    pathspecs = () if paths is None else ("--", *(f":(literal){path}" for path in sorted(paths)))
    listed = run_git("ls-tree", "-r", "-l", "-z", "--full-tree", commit, *pathspecs, binary=True)
    if not listed.ok:
        return None, f"Git could not list the commit: Git exit {listed.returncode}"
    entries = []
    try:
        for record in filter(None, listed.stdout.split(b"\0")):
            meta, _, path = record.partition(b"\t")
            mode, _, oid, size = meta.decode("ascii").split()
            entries.append(Entry(mode, oid, int(size) if size.isdecimal() else None, os.fsdecode(path)))
    except ValueError:
        return None, "Git did not return a readable commit listing"
    return entries, None


class Snapshot(namedtuple("Snapshot", "head files worktree blobs", defaults=(MappingProxyType({}),))):
    """What one read of a repository found, kept after Git is gone: its Head, its commit's files ({path: Entry},
    None if Git could not list them), whether it is a checkout with a work tree rather than a bare repository, and
    the files read from that commit while it was open (a read-only {path: (text, why)}, as blob() gives)."""

    def tracked(self, path):
        """True if the commit has path as a regular or executable file, False if not, None if unknown."""
        if self.files is None:
            return None
        entry = self.files.get(path)
        return entry is not None and entry.mode in REGULAR


def unknown_snapshot(head, wanted, *, worktree):
    """The Snapshot of a repository that could not be read: head says why, and each wanted file is unknown for that
    reason."""
    return Snapshot(head, None, worktree, MappingProxyType({name: (None, head.why) for name in sorted(wanted)}))


def blob(snapshot, run_git, path, max_bytes=MAX_BLOB):
    """(text, None) of the file at path in snapshot's commit, (None, None) if it has none, or (None, why), including
    a file larger than max_bytes, which is never read, or one whose size Git could not read."""
    entry = snapshot.files.get(path)
    return (None, None) if entry is None else read_entry(run_git, entry, snapshot.head.commit, max_bytes)


def git_mode(st_mode):
    """The Git mode of a regular file with st_mode: executable when its owner may execute it."""
    return "100755" if st_mode & stat.S_IXUSR else "100644"


def git_output(objects, *args, error, what, **options):
    """The output of Git run through an objects reader, or error naming what it could not do."""
    result = objects(*args, **options)
    if not result.ok:
        raise error(f"could not {what}: git {args[0]} exit {result.returncode}")
    return result.stdout


def require_commit(objects, commit, *, error, message):
    """Refuse with error(message) anything but a full SHA naming a commit object (not a tag) that objects holds."""
    if isinstance(commit, str) and COMMIT_SHA.fullmatch(commit):
        kind = objects("cat-file", "-t", commit)
        if kind.ok and kind.stdout.strip() == "commit":
            return
    raise error(message)


def commit_entry(run_git, commit, path):
    """(Entry, None) of the one path in commit, listed alone rather than with the whole tree; (None, None) when commit
    has no such path, or (None, why)."""
    entries, why = tree_entries(run_git, commit, [path])
    if why is not None:
        return None, why
    return next((entry for entry in entries if entry.path == path), None), None


def commit_file(run_git, commit, path, max_bytes=MAX_BLOB):
    """blob()'s answer for one path in commit."""
    entry, why = commit_entry(run_git, commit, path)
    return (None, why) if entry is None else read_entry(run_git, entry, commit, max_bytes)


def read_entry(run_git, entry, commit, max_bytes, *, charge=None):
    """(text, None) of a listed file, or (None, why): one that is not a regular file, larger than max_bytes (never
    read), whose size Git could not read, that does not read back at its listed size, or that is not UTF-8."""
    path = entry.path
    if entry.mode not in REGULAR:
        return None, f"{path} at {commit[:12]} is not a regular file"
    if entry.size is None:
        return None, f"{path} at {commit[:12]} cannot be read: Git could not read its size"
    if entry.size > max_bytes:
        return None, f"{path} at {commit[:12]} is larger than {max_bytes} bytes"
    if charge is not None:
        charge(entry.size)
    shown = run_git("cat-file", "blob", entry.oid, binary=True)
    if not shown.ok:
        return None, f"cannot read {path} at {commit[:12]}: Git exit {shown.returncode}"
    if len(shown.stdout) != entry.size:
        return None, f"{path} at {commit[:12]} did not read back at its listed size"
    try:
        return shown.stdout.decode("utf-8"), None
    except UnicodeDecodeError:
        return None, f"{path} at {commit[:12]} is not UTF-8 text"


def read_repository(directory, trusted, runner, wanted=(), *, certify, scratch=None):
    """The Snapshot of the repository at directory, its HEAD read once, with each file in wanted read from that
    commit. certify also requires every directory and file the comparison walks and hashes to be changeable by the
    trusted accounts alone, checked on the descriptors it reads them through; else local changes are unknown. Git
    runs on its objects through a throwaway bare repository with mode 0700 that this account makes, so it reads that
    config, never the repository's own: nothing the owner writes there (filters, includes, hooks, promisor remotes)
    can run a program, and the work tree's .gitattributes can name a filter but nothing defines one. Changing the
    repository meanwhile changes only the data Git reads. That repository is made in scratch, an empty private
    directory the caller owns and removes, when given; else in a temporary directory.

    Git reopens the object directory by path after locate() has walked it, so whoever can replace it could hand Git
    other objects. That is accepted, not a gap: the walk refuses a store that any account but root or the trusted
    owner could change, so only that owner could swap it, and the owner already decides what the store holds. Git
    reads nothing here but objects (no config, hooks, filters or attributes of the owner's), so a swapped store can
    change what the inventory reports about the owner's own checkout, never run code or gain any privilege."""
    def unknown(head, *, worktree):
        return unknown_snapshot(head, wanted, worktree=worktree)

    gitdir, tree, why = locate(directory, trusted)
    if why:
        return unknown(Head(None, None, f"refused: {why}"), worktree=False)
    commit, why = read_ref(gitdir, trusted)
    if not commit:
        return unknown(Head(None, None, why or "HEAD names no commit"), worktree=tree is not None)
    try:
        if scratch is not None:
            return read_commit(Path(scratch) / "git", gitdir, tree, commit, runner, wanted, trusted, certify)
        with tempfile.TemporaryDirectory(prefix="engineer-git-") as temporary:
            return read_commit(Path(temporary) / "git", gitdir, tree, commit, runner, wanted, trusted, certify)
    except OSError as error:
        return unknown(Head(None, None, f"cannot use Git scratch directory: {error.strerror or str(error)}"),
                       worktree=tree is not None)


def read_commit(scratch, gitdir, tree, commit, runner, wanted, trusted, certify):
    """The snapshot of the commit, with Git isolated in scratch."""
    worktree = tree is not None
    made = git(runner, scratch, "init", "--quiet", "--bare", "--template=")
    if not made.ok:
        return unknown_snapshot(Head(None, None, f"cannot run Git on it: Git exit {made.returncode}"), wanted,
                                worktree=worktree)

    def run_git(*args, binary=False):
        env = {"GIT_OBJECT_DIRECTORY": str(gitdir / "objects")}
        return git(runner, scratch, *args, config=ISOLATED, env=env, binary=binary)

    actual = run_git("cat-file", "-t", commit)
    if not actual.ok or actual.stdout.strip() != "commit":
        why = "HEAD does not name a readable commit object"
        if not actual.ok:
            why += f": Git exit {actual.returncode}"
        return unknown_snapshot(Head(None, None, why), wanted, worktree=worktree)
    entries, why = tree_entries(run_git, commit)
    if why:
        return unknown_snapshot(Head(commit, None, why), wanted, worktree=worktree)
    head = local_changes(entries, tree, commit, trusted, certify) if worktree else Head(commit, False, None)
    seen = Snapshot(head, {entry.path: entry for entry in entries}, worktree)
    return seen._replace(blobs=MappingProxyType({name: blob(seen, run_git, name) for name in sorted(wanted)}))


def local_changes(entries, tree, commit, trusted, certify):
    """The Head of a checkout at commit: whether any file commit lists differs, as raw bytes, mode or type, from the
    work tree. Nothing converts the bytes (no filter, attribute or line-ending rule applies) and no index is read.
    Files the commit does not list are not counted, nor are submodules (gitlinks), whose commits are another
    repository's. Against the commit read without Git: HEAD itself could move before Git resolved it. With certify,
    whatever an account outside trusted could change makes the local changes unknown (worktree_blob), as does
    anything the pass does not cover that the gateway could load: a submodule, or a link whose target is not a file
    the commit tracks and the pass verified (linked_outside). That certification finishes before it decides: a
    changed file does not end the pass, which goes on over every tracked path, so changes are known only once all of
    them are covered. An ordinary read stops at the first change."""
    # Git never checks out a path with an empty, . or .. part: a commit naming one could only lead out of the tree.
    if any(part in ("", ".", "..") for entry in entries for part in entry.path.split("/")):
        return Head(commit, None, "local changes unknown: the commit names a path that leaves the work tree")
    if certify and (module := next((entry.path for entry in entries if entry.mode == "160000"), None)):
        return Head(commit, None, f"local changes uncertified: {module} is a submodule, whose files are not measured")
    links, files = {}, set()
    changed = False
    try:
        for mode, oid, size, path in entries:
            if mode == "160000":
                continue
            measured = worktree_blob(Path(tree), path, mode, trusted, certify, expected_size=size)
            if certify:
                if measured.target is not None:
                    links[path] = measured.target
                if mode in REGULAR and measured.mode in REGULAR and measured.oid is not None:
                    files.add(path)
            if (measured.mode, measured.oid) != (mode, oid):
                if not certify:
                    return Head(commit, True, None)
                changed = True
    except OSError as error:
        return Head(commit, None, f"local changes unknown: {error.strerror or type(error).__name__}")
    except ChangedDuringMeasurement as error:
        return Head(commit, None, f"local changes unknown: {error}")
    except Uncertified as error:
        return Head(commit, None, f"local changes uncertified: {error}")
    outside = next((path for path, target in sorted(links.items()) if linked_outside(path, target, files)), None)
    if outside:
        return Head(commit, None, f"local changes uncertified: {outside} links to something other than a verified "
                                  "regular file the commit tracks")
    return Head(commit, changed, None)


def linked_outside(path, target, files):
    """Whether the link at path, whose verified text is target, could resolve to anything but one of files, the
    commit's regular files, which the same pass verified. Only a relative target of leading .. parts, then names,
    staying in the work tree, resolves as it reads: each directory on the way was walked without following links."""
    parts = target.split("/")
    ups = len(parts) - len(list(dropwhile(lambda part: part == "..", parts)))
    names = parts[ups:]
    base = path.split("/")[:-1]
    if target.startswith("/") or ups > len(base) or not names or any(part in ("", ".", "..") for part in names):
        return True
    return "/".join(base[:len(base) - ups] + names) not in files


def worktree_blob(tree, path, mode, trusted, certify, *, expected_size=None):
    """Measure the actual type, mode and bytes, after checking trust in certify mode. Absence or a trusted type
    change is a difference, not a trust failure. A regular file is hashed even with a changed mode in certify mode,
    so links can be checked against files actually measured. O_PATH pins entries without opening special files for
    reading or following links. In a diagnostic read, a regular file of the wrong mode or known wrong size is
    already different. Uncertified and I/O errors reach the caller, never as differences."""
    def differs(actual, size):
        return not certify and (actual != mode or expected_size is not None and size != expected_size)

    def check(where, info, link=False):
        why = certify and refusal(where, info, trusted, False, link)
        if why:
            raise Uncertified(why)

    found = parent(tree, path, check=check)
    if not isinstance(found, Parent):
        return WorktreeBlob()
    with found:
        directory, name, where = found
        try:
            entry = os.open(name, path_only(), dir_fd=directory)
        except FileNotFoundError:
            return WorktreeBlob()
        try:
            info = os.fstat(entry)
            link = stat.S_ISLNK(info.st_mode)
            check(where / name, info, link=link)
            if link:
                if not certify and mode != "120000":
                    return WorktreeBlob("120000")
                target = os.readlink("", dir_fd=entry)  # Linux reads the link held by the O_PATH descriptor.
                data = os.fsencode(target)
                return WorktreeBlob("120000", hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest(), target)
            if not stat.S_ISREG(info.st_mode):
                return WorktreeBlob()
            actual = git_mode(info.st_mode)
            if differs(actual, info.st_size):
                return WorktreeBlob(actual)
            # Reopen the pinned inode for bytes, not its name, which may now refer to something else.
            with open(f"/proc/self/fd/{entry}", "rb") as stream:
                info = os.fstat(stream.fileno())
                check(where / name, info)
                actual = git_mode(info.st_mode)
                if differs(actual, info.st_size):
                    return WorktreeBlob(actual)
                digest, size = hashlib.sha1(b"blob %d\0" % info.st_size), 0
                for block in iter(lambda: stream.read(1 << 20), b""):
                    digest.update(block)
                    size += len(block)
                if size != info.st_size or os.fstat(stream.fileno()).st_size != info.st_size:
                    raise ChangedDuringMeasurement(f"{where / name} changed while being measured")
            return WorktreeBlob(actual, digest.hexdigest())
        finally:
            os.close(entry)
