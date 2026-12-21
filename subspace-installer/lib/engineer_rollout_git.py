"""The rollout exchange over the deployment repository the fleets share (SUB-DOC-11 §2), and the reader of its
designation file. No service loads it yet.

    exchange = GitExchange(cache, url, fleet)     engineer_rollout_exchange.Exchange on the branch engineer/rollouts
    settings = designation(cache, url, fleet, scope)
                                                  Settings from fleet/rollout.json at the deployment HEAD, or None

The branch holds rollouts/<scope>.json, written by the lease holder; fleets/<fleet>.json, written by that fleet
alone; and controls/<scope>.json. A read fetches the branch tip into the cache's private exchange store and returns
a document with, as its version, the commit it was read from. A write commits the one file on exactly that commit
and pushes it as a fast-forward: a push the remote rejects, because the branch has moved on, answers False. It is
never retried, forced or merged; the caller reads again. The first write creates the branch as an orphan, so the
exchange carries none of the repository's own history and fetching it stays small.

Every Git command goes through the SourceCache: its lock and private store, its transport allow-list (HTTPS, and
file:// in tests), the systemd Git credential the caller passes it, bounded deadlines and no replace objects or lazy
fetches. A transport or store failure raises Unavailable, naming the step and never remote output. A written
document is a JSON object of at most VALUE_LIMIT bytes with no URL, credential or hostname in it; a file read back
that is larger, not JSON or not an object is no document. Standard library only.
"""

from contextlib import contextmanager
import json
import os
import re

from engineer_git import commit_file
from engineer_plans import NAME_LIMIT, VALUE_LIMIT, encoded
from engineer_rollout_coordinator import Settings
from engineer_rollout_exchange import ABSENT, Read, Unavailable
from engineer_rollouts import checked_shared, checked_waves
from engineer_source_cache import FetchError, Store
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
    return encoded(document) + "\n"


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

    def read(self, path):
        with self.store() as dest:
            commit = self.tip(dest)
            if commit is None:
                return ABSENT
            text, _ = commit_file(self.cache.local_objects(dest), commit, path, max_bytes=VALUE_LIMIT)
            return Read(None if text is None else readable(text), commit)

    def write(self, path, document, version):
        """Commit document at path on exactly version (None: no branch yet) and push it as a fast-forward. False if
        version is not the branch's tip there; True once the remote has accepted it."""
        content = shareable(document)
        if version is not None and (not isinstance(version, str) or not COMMIT_SHA.fullmatch(version)):
            return False
        with self.store() as dest:
            if version is not None and not self.run(dest, "cat-file", "-e", f"{version}^{{commit}}").ok:
                return False
            commit = self.commit(dest, path, content, version)
            pushed = self.run(dest, "push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", "--",
                              self.url, f"{commit}:{BRANCH}",
                              config=(("push.followTags", "false"), ("http.followRedirects", "false")))
            outcome = next((line for line in pushed.stdout.splitlines() if f":{BRANCH}\t" in line), "")
            if pushed.ok and outcome[:1] in (" ", "*"):
                self.git(dest, "update-ref", "--no-deref", TRACKING, commit, step="record the written exchange")
                return True
            if outcome.startswith("!") and "[rejected]" in outcome:
                return False  # the branch has moved on: the caller reads again
            raise Unavailable("rollout exchange: the remote did not accept the write"
                              + (" (refused)" if outcome.startswith("!") else f" (Git exit {pushed.returncode})"))

    def commit(self, dest, path, content, parent):
        """A commit of parent's tree (or an empty one) with content at path, built in the store's private index."""
        blob, index = dest / "exchange-blob", dest / "exchange-index"
        blob.unlink(missing_ok=True)
        index.unlink(missing_ok=True)
        try:
            descriptor = os.open(blob, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
                stream.write(content)
            env = {"GIT_INDEX_FILE": str(index), **IDENTITY}
            oid = self.git(dest, "hash-object", "-w", "--no-filters", "--", str(blob), step="store the document")
            self.git(dest, "read-tree", *((parent,) if parent else ("--empty",)), env=env, step="read the tree")
            self.git(dest, "update-index", "--add", "--cacheinfo", f"100644,{oid},{path}", env=env,
                     step="stage the document")
            tree = self.git(dest, "write-tree", env=env, step="write the tree")
            return self.git(dest, "commit-tree", tree, *(("-p", parent) if parent else ()), "-m",
                            f"{self.fleet}: {path}", env=env, step="commit the document")
        finally:
            blob.unlink(missing_ok=True)
            index.unlink(missing_ok=True)

    def read_rollout(self, scope):
        """The scope's rollout document; one with a malformed lease or failedAttempts is no document."""
        read = self.read(f"rollouts/{plain_name(scope)}.json")
        return read if read.document is None or rollout_ok(read.document) else Read(None, read.version)

    def write_rollout(self, scope, document, version):
        if isinstance(document, dict) and not rollout_ok(document):
            raise ValueError("A rollout document's lease or failedAttempts is malformed")
        return self.write(f"rollouts/{plain_name(scope)}.json", document, version)

    def read_status(self, fleet):
        return self.read(f"fleets/{plain_name(fleet)}.json")

    def write_status(self, fleet, status, version):
        if fleet != self.fleet:
            raise ValueError("A fleet writes only its own status")
        return self.write(f"fleets/{self.fleet}.json", status, version)

    def read_controls(self, scope):
        return self.read(f"controls/{plain_name(scope)}.json")


def designation(cache, url, fleet, scope, **options):
    """Settings for fleet from fleet/rollout.json at the published HEAD of url's deployment store (the survey's), or
    None when it has no HEAD or no such file. The file is {"coordinator": {"*": fleet, "<vm component>": its host},
    "standby"?, "waves", "shared"?}; ValueError when it is not, Unavailable when the store is busy or unusable.
    options pass on to Settings, such as channel."""
    try:
        with cache.fetching(url, Store.DEPLOYMENT) as dest:
            objects = cache.local_objects(dest)
            head = objects("rev-parse", "--verify", "HEAD^{commit}")
            if not head.ok:
                return None
            text, why = commit_file(objects, head.stdout.strip(), DESIGNATION, max_bytes=VALUE_LIMIT)
    except FetchError as error:
        raise Unavailable(f"rollout designation: {error}") from None
    if text is None:
        if why is not None:
            raise ValueError("The rollout designation cannot be read")
        return None
    data = readable(text)
    if data is None or not set(data) <= {"coordinator", "standby", "waves", "shared"}:
        raise ValueError("The rollout designation is not {coordinator, standby?, waves, shared?}")
    waves = checked_waves(data.get("waves"))
    fleets = [name for wave in waves for name in wave]
    shared = checked_shared(data.get("shared", []), fleets)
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
    return Settings(fleet, scope, waves, shared, coordinator["*"], standby, **options)
