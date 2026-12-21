"""The rollout exchange over the deployment repository the fleets share (SUB-DOC-11 §2), and the reader of its
designation file. No service loads it yet.

    exchange = GitExchange(cache, url, fleet)     engineer_rollout_exchange.Exchange on the branch engineer/rollouts
    settings = designation(cache, url, fleet, scope)
                                                  Settings from fleet/rollout.json at the deployment HEAD, or None

The branch holds rollouts/<scope>.json, written by the lease holder; fleets/<fleet>.json, written by that fleet
alone; and controls/<scope>.json. A read fetches the branch tip into the cache's private exchange store and returns
a document with, as its version, the commit it was read from. A write commits the one file on exactly that commit
and publishes it with a lease on exactly that commit (or on the branch's absence, for the first write): the remote
updates the branch only while it still names the commit that was read. Contention, a moved, deleted or rewound branch
or a ref race at the server, answers False; it is never retried, forced or merged, and the caller reads again. A
confirmed publication is True; an outcome that cannot be confirmed raises Unavailable, and the next read reconciles
it. The first write creates the branch as an orphan, so the exchange carries none of the repository's own history and
fetching it stays small.

Every Git command goes through the SourceCache: its lock and private store, its transport allow-list (HTTPS, and
file:// in tests), the systemd Git credential the caller passes it, bounded deadlines and no replace objects or lazy
fetches. A transport or store failure raises Unavailable, naming the step and never remote output or document
contents. A document is absent only when its path is confirmed missing. A written file is a JSON object, newline
included at most VALUE_LIMIT bytes, with no URL, credential or hostname in it. A malformed status reads as no document,
since it only fails to verify its fleet; a malformed rollout or controls document stops the tick (Unavailable), as
either could otherwise read as a free lease or no defer. Standard library only.
"""

from contextlib import contextmanager
import json
import os
import re
import tempfile

from engineer_git import REGULAR, commit_file, tree_entries
from engineer_plans import NAME_LIMIT, VALUE_LIMIT, canonical
from engineer_rollout_coordinator import Settings
from engineer_rollout_exchange import ABSENT, Read, Unavailable
from engineer_rollouts import checked_shared, checked_waves
from engineer_source_cache import DEPLOYMENT_SOURCE, FetchError, Store, deployment_source
from fleet_validate import COMMIT_SHA

BRANCH = "refs/heads/engineer/rollouts"
TRACKING = "refs/engineer/exchange"
DESIGNATION = "fleet/rollout.json"
TARGET_LIMIT = 256  # failedAttempts entries: at most one per fleet or shared component of a rollout
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._+-]{0,99}")
# What a shared document must never carry: a URL, userinfo, a known token form, a private key, an IP address or a
# dotted host name (a final label of letters that is not a file extension a check might name).
FORBIDDEN = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://|[^\s@/:]+:[^\s@/]+@|\b(?:gh[pousr]_|github_pat_|senr1\.|xox[a-z]-)"
                       r"|-----BEGIN|\bBearer\s|\b\d{1,3}(?:\.\d{1,3}){3}\b", re.IGNORECASE)
HOST = re.compile(r"(?<![\w.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,24})(?![\w.-])", re.IGNORECASE)
EXTENSIONS = frozenset({"py", "json", "md", "sh", "txt", "toml", "yaml", "yml", "js", "ts", "sql", "log", "lock",
                        "service", "timer", "conf"})
SCRATCH = ("exchange-blob", "exchange-index")  # per-write scratch files in the store, by prefix
# A ref update that lost at the server: another push changed the branch between the advertisement and the update.
REF_RACE = re.compile(r"cannot lock ref|failed to (?:update|lock) ref|incorrect old value|stale info|non-fast-forward"
                      r"|fetch first")
IDENTITY = {"GIT_AUTHOR_NAME": "Subspace Engineer", "GIT_AUTHOR_EMAIL": "engineer@engineer.invalid",
            "GIT_COMMITTER_NAME": "Subspace Engineer", "GIT_COMMITTER_EMAIL": "engineer@engineer.invalid"}


def disclosed(value):
    """Whether any key or string in value carries a URL, credential or host name."""
    if isinstance(value, dict):
        return any(disclosed(key) or disclosed(item) for key, item in value.items())
    if isinstance(value, list):
        return any(disclosed(item) for item in value)
    if isinstance(value, str):
        return bool(FORBIDDEN.search(value)) or any(found.group(1).lower() not in EXTENSIONS
                                                     for found in HOST.finditer(value))
    return False


def shareable(document):
    """document as the file a write commits: canonical JSON of an object within VALUE_LIMIT, with no URL, credential
    or host name in it. ValueError otherwise."""
    if not isinstance(document, dict):
        raise ValueError("An exchange document is a JSON object")
    if disclosed(document):
        raise ValueError("An exchange document must not hold a URL, credential or host name")
    text = canonical(document) + "\n"
    if len(text.encode()) > VALUE_LIMIT:
        raise ValueError("An exchange document's file exceeds its limit")
    return text


def rollout_ok(document):
    """Whether a rollout document's lease and failedAttempts, the parts takeover imports, have their bounded shapes."""
    return lease_ok(document.get("lease")) and failures_ok(document)


def lease_ok(lease):
    """None, or {"holder", "expires", "adopting"?}: a printable holder, a non-negative integer expiry, and adopting,
    set while a new holder imports the rollout, a boolean."""
    return lease is None or (isinstance(lease, dict) and {"holder", "expires"} <= set(lease)
                             <= {"holder", "expires", "adopting"} and printable(lease["holder"])
                             and type(lease["expires"]) is int and lease["expires"] >= 0
                             and type(lease.get("adopting", False)) is bool)


def failures_ok(document):
    """Whether a rollout document's failedAttempts, if any, is {target: {"key", "attempt"}}: plain target names, keys
    of at most NAME_LIMIT printable characters and non-negative integer attempts, for at most one entry per target."""
    failures = document.get("failedAttempts", {})
    return isinstance(failures, dict) and len(failures) <= TARGET_LIMIT and all(
        printable(name) and isinstance(entry, dict) and set(entry) == {"key", "attempt"} and printable(entry["key"])
        and type(entry["attempt"]) is int and entry["attempt"] >= 0 for name, entry in failures.items())


def printable(value):
    return isinstance(value, str) and 0 < len(value.encode()) <= NAME_LIMIT and value.isprintable()


def readable(text):
    """The object a file holds, or None for one that is not a JSON object (a file over VALUE_LIMIT is never read)."""
    try:
        document = json.loads(text)
    except (TypeError, ValueError, RecursionError):
        return None
    return document if isinstance(document, dict) else None


def clear_scratch(dest):
    """Remove scratch files, and Git's locks on them, that an interrupted write left in the store."""
    for name in os.listdir(dest):
        if name.startswith(SCRATCH):
            os.unlink(dest / name)


def plain_name(fleet):
    if not isinstance(fleet, str) or not NAME.fullmatch(fleet):
        raise ValueError("A fleet or scope name for the exchange is a plain name")
    return fleet


class GitExchange:
    def __init__(self, cache, url, fleet):
        try:
            cache.check_remote(url)
        except FetchError:
            raise ValueError("The exchange needs an allowed deployment repository URL") from None
        self.cache, self.url, self.fleet = cache, url, plain_name(fleet)

    @contextmanager
    def store(self):
        """The exchange store under the cache's lock; any cache failure is Unavailable."""
        try:
            with self.cache.fetching(self.url, Store.EXCHANGE) as dest:
                clear_scratch(dest)  # left by an interrupted write: no Git runs in the store but under this lock
                yield dest
        except FetchError as error:
            raise Unavailable(f"rollout exchange: {error}") from None

    def run(self, dest, *args, **kwargs):
        """Git on the exchange store through the cache, never following replace refs."""
        return self.cache.git(dest, "--no-replace-objects", *args, **kwargs)

    def git(self, dest, *args, step, **kwargs):
        """run(), raising Unavailable, naming step, when Git fails; its output otherwise."""
        done = self.run(dest, *args, **kwargs)
        if not done.ok:
            raise Unavailable(f"rollout exchange: could not {step} (Git exit {done.returncode})")
        return done.stdout.strip()

    def tip(self, dest):
        """The branch's commit at the remote, fetched into the store, or None when it has no branch yet."""
        listed = self.git(dest, "ls-remote", "--heads", "--", self.url, BRANCH, step="list the exchange branch")
        commits = [line.split("\t", 1)[0] for line in listed.splitlines() if line.endswith(f"\t{BRANCH}")]
        if not commits:
            return None
        if len(commits) != 1 or not COMMIT_SHA.fullmatch(commits[0]):
            raise Unavailable("rollout exchange: the remote listed an unreadable branch")
        if self.run(dest, "cat-file", "-e", f"{commits[0]}^{{commit}}").ok:
            return commits[0]
        try:
            # A fetch proves nothing until it sets its ref afresh; the branch may have moved since it was listed.
            return self.cache._fetch_commit(dest, self.url, BRANCH, TRACKING, "the rollout exchange", "--refmap=",
                                            "--depth=1", expected=None)
        except FetchError as error:
            raise Unavailable(f"rollout exchange: {error}") from None

    def read(self, path, strict):
        """The document at path, as Read; absent only when the path is confirmed missing. A failed listing or object
        read is Unavailable; a malformed file is no document, or Unavailable when strict."""
        with self.store() as dest:
            commit = self.tip(dest)
            if commit is None:
                return ABSENT
            text = self.file(dest, commit, path)
        document = readable(text) if text else None
        if text is not None and document is None and strict:
            raise Unavailable(f"rollout exchange: {path} is malformed")
        return Read(document, commit)

    def file(self, dest, commit, path):
        """The text at path in commit; None when it is missing; "" when it is not a regular UTF-8 file within
        VALUE_LIMIT. Unavailable when Git cannot list or read it."""
        objects = self.cache.local_objects(dest)
        entries, why = tree_entries(objects, commit, [path])
        if why is not None:
            raise Unavailable("rollout exchange: could not list the exchange commit")
        entry = next((item for item in entries if item.path == path), None)
        if entry is None:
            return None
        if entry.mode not in REGULAR or entry.size is None or entry.size > VALUE_LIMIT:
            return ""
        shown = objects("cat-file", "blob", entry.oid, binary=True)
        if not shown.ok or len(shown.stdout) != entry.size:
            raise Unavailable(f"rollout exchange: could not read {path}")
        try:
            return shown.stdout.decode("utf-8")
        except UnicodeDecodeError:
            return ""

    def write(self, path, document, version):
        """Commit document at path on exactly version (None: no branch yet) and publish it with a lease on version.
        False for contention; True once the remote confirms it; Unavailable otherwise."""
        content = shareable(document)
        if version is not None and (not isinstance(version, str) or not COMMIT_SHA.fullmatch(version)):
            raise ValueError("A version is the commit a read returned")
        with self.store() as dest:
            if version is not None and not self.run(dest, "cat-file", "-e", f"{version}^{{commit}}").ok:
                raise Unavailable("rollout exchange: the store lacks the commit that was read")
            commit = self.commit(dest, path, content, version)
            parents = self.git(dest, "rev-list", "--parents", "-n1", commit, step="check the new commit").split()
            if parents != [commit, *((version,) if version else ())]:
                raise Unavailable("rollout exchange: the new commit is not a child of the commit that was read")
            pushed = self.run(dest, "push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no",
                              f"--force-with-lease={BRANCH}:{version or ''}", "--", self.url, f"{commit}:{BRANCH}",
                              config=(("push.followTags", "false"), ("http.followRedirects", "false")))
            outcome = next((line for line in pushed.stdout.splitlines() if f":{BRANCH}\t" in line), "")
            if pushed.ok and outcome[:1] in (" ", "*"):
                # Confirmed at the remote: a failure to note it locally only costs the next read a fetch.
                self.run(dest, "update-ref", "--no-deref", TRACKING, commit)
                return True
            if outcome.startswith("!") and REF_RACE.search(outcome):
                return False  # the branch is no longer the commit that was read: the caller reads again
            raise Unavailable("rollout exchange: the remote did not confirm the write"
                              + (" (refused)" if outcome.startswith("!") else f" (Git exit {pushed.returncode})"))

    def commit(self, dest, path, content, parent):
        """A commit of parent's tree (or an empty one) with content at path, built in a scratch index of its own."""
        handle, blob = tempfile.mkstemp(prefix="exchange-blob-", dir=dest)
        index = f"{dest}/exchange-index-{os.path.basename(blob)[len('exchange-blob-'):]}"
        try:
            with os.fdopen(handle, "w", encoding="utf-8") as stream:
                stream.write(content)
            env = {"GIT_INDEX_FILE": index, **IDENTITY}
            oid = self.git(dest, "hash-object", "-w", "--no-filters", "--", blob, step="store the document")
            self.git(dest, "read-tree", *((parent,) if parent else ("--empty",)), env=env, step="read the tree")
            self.git(dest, "update-index", "--add", "--cacheinfo", f"100644,{oid},{path}", env=env,
                     step="stage the document")
            tree = self.git(dest, "write-tree", env=env, step="write the tree")
            return self.git(dest, "commit-tree", tree, *(("-p", parent) if parent else ()), "-m",
                            f"{self.fleet}: {path}", env=env, step="commit the document")
        finally:
            for name in (blob, index, f"{index}.lock"):
                if os.path.lexists(name):
                    os.unlink(name)

    def read_rollout(self, scope):
        """The scope's rollout document; a malformed one, its lease or failedAttempts included, is Unavailable."""
        path = f"rollouts/{plain_name(scope)}.json"
        read = self.read(path, strict=True)
        if read.document is not None and not rollout_ok(read.document):
            raise Unavailable(f"rollout exchange: {path} is malformed")
        return read

    def write_rollout(self, scope, document, version):
        if isinstance(document, dict) and not rollout_ok(document):
            raise ValueError("A rollout document's lease or failedAttempts is malformed")
        return self.write(f"rollouts/{plain_name(scope)}.json", document, version)

    def read_status(self, fleet):
        return self.read(f"fleets/{plain_name(fleet)}.json", strict=False)

    def write_status(self, fleet, status, version):
        if fleet != self.fleet:
            raise ValueError("A fleet writes only its own status")
        return self.write(f"fleets/{self.fleet}.json", status, version)

    def read_controls(self, scope):
        return self.read(f"controls/{plain_name(scope)}.json", strict=True)


def designation(cache, url, fleet, scope, **options):
    """Settings for fleet from fleet/rollout.json at the published HEAD of the survey's deployment store, or None when
    that store was never initialised or the file is absent. The store must record (refresh_deployment) that its HEAD
    came from url; otherwise, or when it cannot be read, Unavailable. The file is {"coordinator": {"*": fleet,
    "<vm component>": its host}, "standby"?, "waves", "shared"?}; ValueError when it is not, or names a topology the
    exchange cannot carry. options pass on to Settings, such as channel."""
    if not os.path.isdir(cache.store_path(url, Store.DEPLOYMENT)):
        return None
    try:
        with cache.fetching(url, Store.DEPLOYMENT) as dest:
            objects = cache.local_objects(dest)
            source = objects("config", "--get", DEPLOYMENT_SOURCE)
            head = objects("rev-parse", "--verify", "--quiet", "HEAD^{commit}")
            if not head.ok and source.returncode == 1:
                return None  # initialised, never published
            if not head.ok or not source.ok or source.stdout.strip() != deployment_source(url):
                raise Unavailable("rollout designation: the deployment store is not proven to hold that repository")
            text, why = commit_file(objects, head.stdout.strip(), DESIGNATION, max_bytes=VALUE_LIMIT)
    except FetchError as error:
        raise Unavailable(f"rollout designation: {error}") from None
    if text is None:
        if why is not None:
            raise Unavailable("rollout designation: fleet/rollout.json cannot be read")
        return None
    return designated(readable(text), fleet, scope, options)


def designated(data, fleet, scope, options):
    """Settings from a designation file's object; ValueError for one that is malformed or that the exchange cannot
    represent: plain fleet, component and scope names, and a worst-case rollout document within its file limit."""
    if data is None or not set(data) <= {"coordinator", "standby", "waves", "shared"}:
        raise ValueError("The rollout designation is not {coordinator, standby?, waves, shared?}")
    waves = checked_waves(data.get("waves"))
    fleets = [name for wave in waves for name in wave]
    shared = checked_shared(data.get("shared", []), fleets)
    for name in (scope, fleet, *fleets, *(item["component"] for item in shared)):
        plain_name(name)
    coordinator = data.get("coordinator")
    if not isinstance(coordinator, dict) or coordinator.get("*") not in fleets:
        raise ValueError("The rollout designation names a coordinator fleet under \"*\"")
    hosts = {item["component"]: item.get("host") for item in shared}
    if any(name != "*" and (name not in hosts or hosts[name] is None or hosts[name] != host)
           for name, host in coordinator.items()):
        raise ValueError("A component's coordinator is the fleet that hosts that vm component")
    standby = data.get("standby")
    if standby is not None and (standby not in fleets or standby == coordinator["*"]):
        raise ValueError("The standby is another fleet of the rollout")
    targets = [*fleets, *(f"shared:{item['component']}" for item in shared)]
    worst = {"key": "f" * 64, "scope": scope, "targetDigest": "f" * 64, "waves": [list(wave) for wave in waves],
             "shared": list(shared), "state": "canary-verify", "wave": len(waves), "haltedIn": "canary-verify",
             "deferredFrom": "canary-verify", "sharedAt": 2**40, "targets": dict.fromkeys(targets, "skipped"),
             "failedAttempts": {name: {"key": "f" * 64, "attempt": 2**31} for name in targets},
             "lease": {"holder": max(fleets, key=len), "expires": 2**40, "adopting": True}}
    if len(targets) > TARGET_LIMIT or len((canonical(worst) + "\n").encode()) > VALUE_LIMIT:
        raise ValueError("The rollout designation is too large for the exchange to carry")
    return Settings(fleet, scope, waves, shared, coordinator["*"], standby, **options)
