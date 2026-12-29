"""The rollout exchange over the deployment repository the fleets share (SUB-DOC-11 §2), and the reader of its
designation file. No service loads it yet.

    exchange = GitExchange(cache, url, fleet)     engineer_rollout_exchange.Exchange on the branch engineer/rollouts
    settings = designation(cache, url, fleet, scope)
                                                  Settings from fleet/rollout.json at the deployment HEAD, or None

The branch holds rollouts/<scope>.json, written by the lease holder; fleets/<fleet>.json, written by that fleet
alone; and controls/<scope>.json. A read returns a document with, as its version, the branch commit it was read from;
a status read reuses the tip listed within TIP_SECONDS, so a tick lists the remote about once for all the fleets'
statuses, and every write forgets it. Rollout and controls reads, which carry the lease and the defer, always list
afresh, so a recheck of ownership before an external write sees the branch as it is. At deploy admission,
authorise_turn(scope, document) lists the branch afresh and reads the rollout and controls at that one tip: the turn
stands only while the rollout still matches document on TURN, under an unexpired lease of the same holder, with no
defer.

A write is a compare-and-swap on the one document. When the branch still names the version, the file is committed
on it. When the branch has moved on, from the version within HISTORY first-parent commits, and the file there is still
the one the version had, the file is committed on the current tip instead; any other move, the file changed, the
branch deleted or rewound, is contention. Either way the commit's only parent is the tip it was built on, and it is
published with a lease on exactly that tip (or on the branch's absence, for the first write), so the remote updates
the branch only while it still names it. Contention, including a ref race at the server, answers False; it is never
retried, forced or merged, and the caller reads again. A confirmed publication is True; an outcome that cannot be
confirmed raises Unavailable, and the next read reconciles it. The first write creates the branch as an orphan, so the
exchange carries none of the repository's own history and fetching it stays small; the store is compacted once its
loose objects pass LOOSE_LIMIT.

Every Git command goes through the SourceCache: its lock and private store, its transport allow-list (HTTPS, and
file:// in tests), the systemd Git credential the caller passes it, bounded deadlines and no replace objects or lazy
fetches. A transport or store failure raises Unavailable, naming the step and never remote output or document
contents. A document is absent only when its path is confirmed missing. A malformed status reads as no document,
since it only fails to verify its fleet; a present rollout or controls document that is unreadable, malformed or not
one the projection would publish reads as INVALID, never as absent. Every write commits only the projection of its
document (engineer_rollout_publish.py), the allow-listed fields alone. A document refused for writing (a listed field
out of its bounds, larger than VALUE_LIMIT with its newline, or carrying a URL, credential or host name) raises
Unavailable naming the field, never its value. Standard library only.
"""

from contextlib import contextmanager
import json
import os
import re
import tempfile
import time

from engineer_git import REGULAR, commit_file, tree_entries
from engineer_plans import VALUE_LIMIT, canonical
from engineer_rollout_coordinator import Settings
from engineer_rollout_exchange import ABSENT, INVALID, Read, Unavailable
from engineer_rollout_publish import (FIELDS, ITEMS, Refused, published_controls, published_rollout,
                                      published_status)
from engineer_rollouts import checked_shared, checked_waves
from engineer_repository_lease import SourceError
from engineer_source_cache import DEPLOYMENT_SOURCE, Store, deployment_source
from fleet_validate import COMMIT_SHA

BRANCH = "refs/heads/engineer/rollouts"
TRACKING = "refs/engineer/exchange"
DESIGNATION = "fleet/rollout.json"
TIP_SECONDS = 5  # how long a listed tip serves reads
HISTORY = 64  # first-parent commits searched for the version a write names
LOOSE_LIMIT = 1024  # loose objects in the exchange store before it is compacted
TURN = ("key", "state", "wave", "haltedIn", "deferredFrom", "sharedAt", "targets", "failedAttempts")
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._+-]{0,99}")
# What a shared document must never carry: a URL, userinfo, a known token form, a private key or an IP address.
FORBIDDEN = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://|[^\s@/:]+:[^\s@/]+@|\b(?:gh[pousr]_|github_pat_|senr1\.|xox[a-z]-)"
                       r"|-----BEGIN|\bBearer\s|\b\d{1,3}(?:\.\d{1,3}){3}\b", re.IGNORECASE)
# A host name: dotted labels ending in a public or private-network top-level name. Unit, file and fleet names, such as
# subspace-api.service, engineer.json or saturn.calypso, end otherwise.
HOST = re.compile(r"(?<![\w.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(com|net|org|io|dev|app|ai|co|cloud|info|"
                  r"biz|eu|us|uk|de|internal|local|lan|corp|intranet|home|arpa|test|example|invalid|localhost)"
                  r"(?![\w.-])", re.IGNORECASE)
SCRATCH = ("exchange-blob", "exchange-index")  # per-write scratch files in the store, by prefix
# A ref update that lost at the server: another push changed the branch between the advertisement and the update.
REF_RACE = re.compile(r"cannot lock ref|failed to (?:update|lock) ref|incorrect old value|stale info|non-fast-forward"
                      r"|fetch first")
IDENTITY = {"GIT_AUTHOR_NAME": "Subspace Engineer", "GIT_AUTHOR_EMAIL": "engineer@engineer.invalid",
            "GIT_COMMITTER_NAME": "Subspace Engineer", "GIT_COMMITTER_EMAIL": "engineer@engineer.invalid"}


def disclosure(value, path="document"):
    """The path of the first key or string in value that carries a URL, credential or host name, or None. A path
    names a listed field by its name and any other map entry by its position, never by its key, which is untrusted
    text."""
    items = value.items() if isinstance(value, dict) else enumerate(value) if isinstance(value, list) else ()
    for index, (key, item) in enumerate(items):
        if isinstance(value, list):
            here = f"{path}[{key}]"
        else:
            here = f"{path}.{key}" if key in FIELDS else f"{path}[key {index}]"
        if disclosure(key):
            return f"{here} (a key)"
        found = disclosure(item, here)
        if found:
            return found
    if isinstance(value, str) and (FORBIDDEN.search(value) or HOST.search(value)):
        return path
    return None


def valid_unicode(value):
    """Whether every string in value, keys included, encodes as UTF-8: JSON can carry lone surrogates that cannot."""
    try:
        json.dumps(value, ensure_ascii=False).encode("utf-8")
    except (UnicodeEncodeError, TypeError, ValueError, RecursionError):
        return False
    return True


def shareable(path, document):
    """document as the file a write commits, canonical JSON and a newline within VALUE_LIMIT, with no URL, credential
    or host name in it; Unavailable, naming the field, otherwise."""
    field = "document" if not isinstance(document, dict) or not valid_unicode(document) else disclosure(document)
    if field is not None:
        raise Unavailable(f"rollout exchange: refused {path}: {field} is not shareable")
    text = canonical(document) + "\n"
    if len(text.encode()) > VALUE_LIMIT:
        raise Unavailable(f"rollout exchange: refused {path}: it exceeds the file limit")
    return text


def readable(text):
    """The object a file holds, or None for one that is not a JSON object of valid Unicode (a file over VALUE_LIMIT
    is never read)."""
    try:
        document = json.loads(text)
    except (TypeError, ValueError, RecursionError):
        return None
    return document if isinstance(document, dict) and valid_unicode(document) else None


def usable(text, projection):
    """The document a coordination file holds: None when it is missing, INVALID when it is unreadable or refused."""
    document = readable(text) if text else None
    if text is not None and document is not None:
        try:
            projection(document)
        except Refused:
            document = None
    return None if text is None else INVALID if document is None else document


def clear_scratch(dest):
    """Remove scratch files, and Git's locks on them, that an interrupted write left in the store."""
    for name in os.listdir(dest):
        if name.startswith(SCRATCH):
            os.unlink(dest / name)


def plain_name(fleet):
    """fleet, a fleet, component or scope name the exchange may carry: plain, and no host name."""
    if not isinstance(fleet, str) or not NAME.fullmatch(fleet) or disclosure(fleet):
        raise ValueError("A fleet or scope name for the exchange is a plain name, not a host name")
    return fleet


class GitExchange:
    def __init__(self, cache, url, fleet, clock=time.monotonic, wall=time.time):
        try:
            cache.check_remote(url)
        except SourceError:
            raise ValueError("The exchange needs an allowed deployment repository URL") from None
        self.cache, self.url, self.fleet, self.clock, self.wall = cache, url, plain_name(fleet), clock, wall
        self.listed = None  # (when, tip): the remote's branch as last listed

    @contextmanager
    def store(self):
        """The exchange store under the cache's lock; any cache failure is Unavailable."""
        try:
            with self.cache.fetching(self.url, Store.EXCHANGE) as dest:
                clear_scratch(dest)  # left by an interrupted write: no Git runs in the store but under this lock
                yield dest
        except SourceError as error:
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

    def tip(self, dest, fresh=False):
        """The branch's commit at the remote, in the store, or None when it has no branch yet: listed at most every
        TIP_SECONDS unless fresh."""
        if not fresh and self.listed and 0 <= self.clock() - self.listed[0] < TIP_SECONDS:
            return self.listed[1]
        listed = self.git(dest, "ls-remote", "--heads", "--", self.url, BRANCH, step="list the exchange branch")
        commits = [line.split("\t", 1)[0] for line in listed.splitlines() if line.endswith(f"\t{BRANCH}")]
        if len(commits) > 1 or commits and not COMMIT_SHA.fullmatch(commits[0]):
            raise Unavailable("rollout exchange: the remote listed an unreadable branch")
        tip = commits[0] if commits else None
        if tip and not self.run(dest, "cat-file", "-e", f"{tip}^{{commit}}").ok:
            tip = self.fetch(dest, 1)
        self.listed = (self.clock(), tip)
        return tip

    def fetch(self, dest, depth):
        """The branch's tip fetched afresh with depth first-parent commits; it may have moved since it was listed."""
        try:
            return self.cache.fetch_commit(dest, self.url, BRANCH, TRACKING, "the rollout exchange", "--refmap=",
                                           f"--depth={depth}")
        except SourceError as error:
            raise Unavailable(f"rollout exchange: {error}") from None

    def read(self, path, strict):
        """The document at path, as Read; absent only when the path is confirmed missing. A failed listing or object
        read is Unavailable; a malformed status is no document. A strict read, of coordination state, lists the
        branch afresh and reads a malformed document as INVALID."""
        with self.store() as dest:
            commit = self.tip(dest, fresh=strict)
            if commit is None:
                return ABSENT
            text = self.file(dest, commit, path)
        document = readable(text) if text else None
        if text is not None and document is None and strict:
            return Read(INVALID, commit)
        return Read(document, commit)

    def entry(self, dest, commit, path):
        """The tree entry at path in commit, or None when it is missing; Unavailable when Git cannot list it."""
        entries, why = tree_entries(self.cache.local_objects(dest), commit, [path])
        if why is not None:
            raise Unavailable("rollout exchange: could not list the exchange commit")
        return next((item for item in entries if item.path == path), None)

    def file(self, dest, commit, path):
        """The text at path in commit; None when it is missing; "" when it is not a regular UTF-8 file within
        VALUE_LIMIT. Unavailable when Git cannot list or read it."""
        entry = self.entry(dest, commit, path)
        if entry is None:
            return None
        if entry.mode not in REGULAR or entry.size is None or entry.size > VALUE_LIMIT:
            return ""
        shown = self.cache.local_objects(dest)("cat-file", "blob", entry.oid, binary=True)
        if not shown.ok or len(shown.stdout) != entry.size:
            raise Unavailable(f"rollout exchange: could not read {path}")
        try:
            return shown.stdout.decode("utf-8")
        except UnicodeDecodeError:
            return ""

    def base(self, dest, path, version):
        """The commit to build a write of path on: the branch's current tip if it still holds path as version did,
        None for no branch yet, or False for contention."""
        tip = self.tip(dest, fresh=True)
        if tip == version:
            return tip
        if tip is None:
            return False  # deleted since the read
        if version is not None:
            tip = self.fetch(dest, HISTORY)  # with the history to compare, and wherever the branch is now
            history = self.git(dest, "rev-list", "--first-parent", f"--max-count={HISTORY}", tip,
                               step="read the exchange history").split()
            if version not in history:
                return False  # rewound, replaced, or too far behind to compare
        before = self.entry(dest, version, path) if version else None
        after = self.entry(dest, tip, path)
        same = (before and (before.oid, before.mode)) == (after and (after.oid, after.mode))
        return tip if same else False

    def write(self, path, document, version):
        """Commit document at path for version (None: no branch yet) and publish it with a lease on the tip it was
        built on. False for contention; True once the remote confirms it; Unavailable otherwise."""
        content = shareable(path, document)
        if version is not None and (not isinstance(version, str) or not COMMIT_SHA.fullmatch(version)):
            raise ValueError("A version is the commit a read returned")
        try:
            return self.publish(path, content, version)
        finally:
            self.listed = None  # whatever the outcome, the branch may have moved

    def publish(self, path, content, version):
        with self.store() as dest:
            if version is not None and not self.run(dest, "cat-file", "-e", f"{version}^{{commit}}").ok:
                raise Unavailable("rollout exchange: the store lacks the commit that was read")
            parent = self.base(dest, path, version)
            if parent is False:
                return False
            commit = self.commit(dest, path, content, parent)
            parents = self.git(dest, "rev-list", "--parents", "-n1", commit, step="check the new commit").split()
            if parents != [commit, *((parent,) if parent else ())]:
                raise Unavailable("rollout exchange: the new commit is not a child of the tip it was built on")
            pushed = self.run(dest, "push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no",
                              f"--force-with-lease={BRANCH}:{parent or ''}", "--", self.url, f"{commit}:{BRANCH}",
                              config=(("push.followTags", "false"), ("http.followRedirects", "false")))
            outcome = next((line for line in pushed.stdout.splitlines() if f":{BRANCH}\t" in line), "")
            if pushed.ok and outcome[:1] in (" ", "*"):
                # Confirmed at the remote: failing to note it locally only costs the next read a fetch.
                self.run(dest, "update-ref", "--no-deref", TRACKING, commit)
                self.compact(dest)
                return True
            if outcome.startswith("!") and REF_RACE.search(outcome):
                return False  # the branch is no longer the tip this was built on: the caller reads again
            raise Unavailable("rollout exchange: the remote did not confirm the write"
                              + (" (refused)" if outcome.startswith("!") else f" (Git exit {pushed.returncode})"))

    def compact(self, dest):
        """Pack the store once its loose objects pass LOOSE_LIMIT; a failure only leaves it for the next write."""
        counted = self.run(dest, "count-objects", "-v")
        loose = next((int(line.split()[1]) for line in counted.stdout.splitlines()
                      if line.startswith("count: ") and line.split()[1].isdecimal()), 0) if counted.ok else 0
        if loose > LOOSE_LIMIT:
            self.run(dest, "gc", "--quiet", "--prune=now", config=(("gc.autoDetach", "false"),))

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

    def checked(self, path, projection):
        """The coordination document at path, INVALID when it is not one projection would publish."""
        read = self.read(path, strict=True)
        if isinstance(read.document, dict):
            try:
                projection(read.document)
            except Refused:
                return Read(INVALID, read.version)
        return read

    def projected(self, path, projection, document, version):
        """Write projection(document), the published fields alone, at path."""
        if not valid_unicode(document):
            raise Unavailable(f"rollout exchange: refused {path}: document is not shareable")
        try:
            document = projection(document)
        except Refused as error:
            raise Unavailable(f"rollout exchange: refused {path}: {error}") from None
        return self.write(path, document, version)

    def read_rollout(self, scope):
        return self.checked(f"rollouts/{plain_name(scope)}.json", published_rollout)

    def write_rollout(self, scope, document, version):
        return self.projected(f"rollouts/{plain_name(scope)}.json", published_rollout, document, version)

    def read_status(self, fleet):
        """What fleet published, as its projection: a status the projection refuses reads as no document."""
        read = self.read(f"fleets/{plain_name(fleet)}.json", strict=False)
        if read.document is None:
            return read
        try:
            return Read(published_status(read.document), read.version)
        except Refused:
            return Read(None, read.version)

    def write_status(self, fleet, status, version):
        if fleet != self.fleet:
            raise ValueError("A fleet writes only its own status")
        return self.projected(f"fleets/{self.fleet}.json", published_status, status, version)

    def read_controls(self, scope):
        return self.checked(f"controls/{plain_name(scope)}.json", published_controls)

    def authorise_turn(self, scope, document):
        """Whether document is still the scope's turn, checked inside deploy admission: the rollout and controls read
        at one tip, listed afresh past any cached listing; the rollout matching document on TURN, its lease held by
        document's holder and unexpired; and no defer. A missing or INVALID rollout, or INVALID controls, is False; a
        transport or store failure is Unavailable."""
        files = ((f"rollouts/{plain_name(scope)}.json", published_rollout),
                 (f"controls/{plain_name(scope)}.json", published_controls))
        with self.store() as dest:
            tip = self.tip(dest, fresh=True)
            if tip is None:
                return False
            current, controls = [usable(self.file(dest, tip, path), projection) for path, projection in files]
        if not isinstance(document, dict) or not isinstance(current, dict) or controls is INVALID:
            return False
        lease, holder = current.get("lease") or {}, (document.get("lease") or {}).get("holder")
        return ((controls or {}).get("defer") is not True and all(current.get(f) == document.get(f) for f in TURN)
                and holder is not None and lease.get("holder") == holder and lease["expires"] > self.wall())

    def write_controls(self, scope, controls, version):
        """An operator's controls for the scope, written from their request."""
        return self.projected(f"controls/{plain_name(scope)}.json", published_controls, controls, version)


def designation(cache, url, fleet, scope, **options):
    """Settings for fleet from fleet/rollout.json at the published HEAD of the survey's deployment store, or None when
    that store was never initialised or the file is absent. The store must record (refresh_deployment) that its HEAD
    came from url; otherwise, or when it cannot be read, Unavailable. The file is {"coordinator": {"*": fleet},
    "standby"?, "waves", "shared"?}; ValueError when it is not, or names a topology the exchange cannot carry.
    options pass on to Settings, such as channel."""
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
    except SourceError as error:
        raise Unavailable(f"rollout designation: {error}") from None
    if text is None:
        if why is not None:
            raise Unavailable("rollout designation: fleet/rollout.json cannot be read")
        return None
    return designated(readable(text), fleet, scope, options)


def designated(data, fleet, scope, options):
    """Settings from a designation file's object; ValueError for one that is malformed or that the exchange cannot
    represent: plain fleet, component and scope names, and a worst-case rollout document within its file limit. Leases
    are per rollout, so the coordinator map names only "*"."""
    if data is None or not set(data) <= {"coordinator", "standby", "waves", "shared"}:
        raise ValueError("The rollout designation is not {coordinator, standby?, waves, shared?}")
    waves = checked_waves(data.get("waves"))
    fleets = [name for wave in waves for name in wave]
    shared = checked_shared(data.get("shared", []), fleets)
    for name in (scope, fleet, *fleets, *(item["component"] for item in shared)):
        plain_name(name)
    coordinator = data.get("coordinator")
    if not isinstance(coordinator, dict) or set(coordinator) != {"*"} or coordinator["*"] not in fleets:
        raise ValueError("The rollout designation's coordinator is {\"*\": fleet}, a fleet of the rollout")
    standby = data.get("standby")
    if standby is not None and (standby not in fleets or standby == coordinator["*"]):
        raise ValueError("The standby is another fleet of the rollout")
    targets = [*fleets, *(f"shared:{item['component']}" for item in shared)]
    worst = {"key": "f" * 64, "scope": scope, "targetDigest": "f" * 64, "waves": [list(wave) for wave in waves],
             "shared": list(shared), "state": "canary-verify", "wave": len(waves), "haltedIn": "canary-verify",
             "deferredFrom": "canary-verify", "sharedAt": 2**40, "targets": dict.fromkeys(targets, "skipped"),
             "failedAttempts": {name: {"key": "f" * 64, "attempt": 2**31} for name in targets},
             "lease": {"holder": max(fleets, key=len), "expires": 2**40, "adopting": True}}
    if len(targets) > ITEMS or len((canonical(worst) + "\n").encode()) > VALUE_LIMIT:
        raise ValueError("The rollout designation is too large for the exchange to carry")
    return Settings(fleet, scope, waves, shared, coordinator["*"], standby, **options)
