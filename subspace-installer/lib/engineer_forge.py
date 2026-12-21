"""Repository-bound GitHub publication for update plans. No service loads it yet."""

import base64
from contextlib import AbstractContextManager, contextmanager
from dataclasses import dataclass
import http.client
import json
import os
from pathlib import Path
import re
import tempfile
from collections.abc import Callable
from typing import BinaryIO, Protocol
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from engineer_git import ISOLATED, ORIGINAL_OBJECTS, git, locate
from engineer_source_cache import private
from engineer_trust import read_trusted, trusted_uids
from engineer_model import FORGE_CREDENTIAL as CREDENTIAL
from fleet_validate import COMMIT_SHA
from github_policy import is_pins_repository

TOKEN = re.compile(r"[A-Za-z0-9._-]{1,2048}")
REF = re.compile(r"[A-Za-z0-9][A-Za-z0-9_./-]{0,240}")
MAX_REPLY = 4 * 1024 * 1024
PAGE_SIZE = 100
MAX_CHECK_PAGES = 10
# Publication's Git: HTTPS only, no redirects, credential helpers or tags.
PUSH_CONFIG = (("protocol.allow", "never"), ("protocol.https.allow", "always"), ("http.followRedirects", "false"),
               ("credential.helper", ""), ("push.followTags", "false"))



class ForgeError(RuntimeError):
    """The request was refused or its evidence does not establish a safe next step."""


class PublicationPrerequisite(ForgeError):
    """An operator-controlled input must be fixed before publication."""

    def action(self, noun):
        raise NotImplementedError


class CredentialUnavailable(PublicationPrerequisite):
    """The scoped publication credential could not be read or minted."""

    def action(self, noun):
        return f"give the update unit a scoped {noun} publication credential ({str(self)[:160]})"


class DefaultBranchUnavailable(PublicationPrerequisite):
    """The forge did not identify a default branch."""

    def action(self, noun):
        return f"verify the {noun} repository's default branch"


class BaseBranchUnavailable(PublicationPrerequisite):
    """The recorded base is missing or is not eligible for a new publication."""

    def action(self, noun):
        return f"{str(self)} for the {noun} repository"


class Unconfirmed(ForgeError):
    """A publication may have taken effect; look it up before doing it again."""


class StaleHead(ForgeError):
    """A branch or pull request names a commit other than the expected one."""


class HTTPFailure(ForgeError):
    def __init__(self, code):
        super().__init__(f"GitHub returned HTTP {code}")
        self.code = code


class RateLimited(HTTPFailure):
    """GitHub refused a request because of primary or secondary throttling."""


class NoAnswer(ForgeError):
    """No readable response was received from GitHub."""


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class GitHubOpener(Protocol):
    def __call__(self, request: Request, *, timeout: int) -> AbstractContextManager[BinaryIO]: ...


def direct_opener():
    return build_opener(ProxyHandler({}), NoRedirect()).open


def github_rate_limited(code, headers, response):
    """Classify throttling from headers or a bounded 403 error body, without exposing the body."""
    if code == 429:
        return True
    if code != 403:
        return False
    headers = headers or {}
    if headers.get("X-RateLimit-Remaining") == "0" or headers.get("Retry-After") is not None:
        return True
    try:
        raw = response.read(8193)
        row = json.loads(raw) if len(raw) <= 8192 else None
    except (OSError, ValueError, RecursionError, AttributeError, http.client.HTTPException):
        return False
    message = row.get("message") if isinstance(row, dict) else None
    return isinstance(message, str) and "rate limit" in message.lower()


def retryable(error):
    """Transient forge refusals; an unconfirmed write has a separate reconciliation contract."""
    return (isinstance(error, (NoAnswer, RateLimited))
            or isinstance(error, HTTPFailure) and (error.code == 429 or error.code >= 500))


def github_json(repository, method, path, *, opener: GitHubOpener, token=None, query=None, data=None):
    """The bounded GitHub REST transport for a proved owner/repository, public or authenticated."""
    if not is_pins_repository(repository):
        raise ForgeError("expected a GitHub owner/repository name")
    url = f"https://api.github.com/repos/{repository}{path}"
    if query:
        url += "?" + urlencode(query)
    headers = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
               "Content-Type": "application/json", "User-Agent": "subspace-engineer"}
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    request = Request(url, method=method, data=json.dumps(data).encode() if data is not None else None, headers=headers)
    try:
        with opener(request, timeout=30) as reply:
            raw = reply.read(MAX_REPLY + 1)
            if len(raw) > MAX_REPLY:
                raise ValueError
            return json.loads(raw)
    except HTTPError as error:
        try:
            limited = github_rate_limited(error.code, error.headers, error)
        finally:
            error.close()
        raise (RateLimited if limited else HTTPFailure)(error.code) from None
    except (OSError, ValueError, RecursionError, http.client.HTTPException):
        raise NoAnswer("GitHub did not return a readable response") from None


def branch_ref(branch):
    if (not isinstance(branch, str) or not REF.fullmatch(branch) or ".." in branch or branch.endswith(".")
            or any(not part or part.startswith(".") or part.endswith(".lock") for part in branch.split("/"))):
        raise ForgeError("invalid branch name")
    return branch


def engineer_branch(branch):
    branch_ref(branch)
    if not branch.startswith("engineer/"):
        raise ForgeError("only an Engineer feature branch may be published")
    return branch


def require_commit(observed, expected, what):
    """The one refusal of a branch or pull request that names a commit other than the expected one."""
    if observed != expected:
        raise StaleHead(f"{what} does not name the expected commit")


def commit_sha(value):
    if not isinstance(value, str) or not COMMIT_SHA.fullmatch(value):
        raise ForgeError("a full commit SHA is required")
    return value


@dataclass(frozen=True)
class Pull:
    number: int
    commit: str
    state: str
    merged_commit: str | None


def field(row, *path):
    for key in path:
        if not isinstance(row, dict):
            return None
        row = row.get(key)
    return row


def pull_number(number):
    if type(number) is not int or number < 1:
        raise ForgeError("invalid pull request number")
    return number


@dataclass(frozen=True)
class Listing:
    """One of GitHub's check listings for a commit: where it is, the fields kept with their types, and the field
    naming its commit, on each item (per_item) or once on the reply."""
    endpoint: str
    items: str
    query: dict[str, str]
    fields: dict[str, tuple[type, ...]]
    sha: str
    per_item: bool


CHECK_RUNS = Listing("check-runs", "check_runs", {"filter": "latest"},
                     {"name": (str,), "status": (str,), "conclusion": (str, type(None))}, "head_sha", True)
STATUSES = Listing("status", "statuses", {}, {"context": (str,), "state": (str,)}, "sha", False)


class Forge:
    """A single validated repository and a narrowly scoped, in-memory credential."""

    def __init__(self, repository, token, *, opener=None):
        if not is_pins_repository(repository):
            raise ForgeError("expected a GitHub owner/repository name")
        if not callable(token):
            self._checked_token(token)
        self.repository = repository
        self._token = token
        self._open = opener or direct_opener()

    @classmethod
    def from_systemd(cls, repository, directory=None):
        return cls(repository, cls.systemd_token(directory))

    @staticmethod
    def systemd_token(directory=None):
        directory = os.environ.get("CREDENTIALS_DIRECTORY") if directory is None else directory
        if not directory:
            raise CredentialUnavailable("the update service has no forge credential directory")
        token, why = read_trusted(Path(directory) / CREDENTIAL, trusted_uids(), max_bytes=2049)
        if why or token is None:
            raise CredentialUnavailable("the update service cannot read its forge credential")
        return token.removesuffix("\n")

    @staticmethod
    def _checked_token(token):
        if not isinstance(token, str) or not TOKEN.fullmatch(token):
            raise CredentialUnavailable("the forge credential is missing or invalid")
        return token

    def _authenticated_token(self):
        if callable(self._token):
            self._token = self._checked_token(self._token())
        return self._token

    def _request(self, method, path, *, query=None, data=None):
        return github_json(self.repository, method, path, token=self._authenticated_token(), opener=self._open,
                           query=query, data=data)

    def default_branch(self):
        """GitHub's reported default branch, apart from the publication naming policy: _main is fine. Only compared,
        or quoted into a path whose ref echo _branch_head checks."""
        name = field(self._request("GET", ""), "default_branch")
        if not isinstance(name, str) or not 0 < len(name) <= 255:
            raise DefaultBranchUnavailable("GitHub reported an invalid default branch")
        return name

    def _branch_head(self, branch):
        row = self._request("GET", f"/git/ref/heads/{quote(branch, safe='')}")
        if field(row, "ref") != f"refs/heads/{branch}" or field(row, "object", "type") != "commit":
            raise ForgeError("GitHub did not establish the requested branch head")
        return commit_sha(field(row, "object", "sha"))

    def remote_head(self, branch):
        """The commit the published branch names, or None when GitHub has no such branch."""
        try:
            return self._branch_head(branch)
        except HTTPFailure as error:
            if error.code == 404:
                return None
            raise

    @property
    def push_url(self):
        return f"https://github.com/{self.repository}.git"

    def push_environment(self):
        """Git configuration for the child's environment only. No token in the URL, command, file or diagnostics."""
        basic = base64.b64encode(f"x-access-token:{self._authenticated_token()}".encode()).decode()
        return {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": f"http.{self.push_url}.extraHeader",
                "GIT_CONFIG_VALUE_0": f"Authorization: Basic {basic}"}

    def publication(self, branch, base, *, new_policy: Callable[["Publication", str], None] | None = None):
        return Publication(self, branch, base, new_policy)

    def _check_pages(self, commit, listing):
        """Fetch every page of a listing, each the size its count calls for, then check the whole listing once."""
        items, named, total = [], [], None
        for page in range(1, MAX_CHECK_PAGES + 1):
            reply = self._request("GET", f"/commits/{commit}/{listing.endpoint}",
                                  query={"per_page": PAGE_SIZE, "page": page, **listing.query})
            count, batch = field(reply, "total_count"), field(reply, listing.items)
            if (type(count) is not int or not 0 <= count <= PAGE_SIZE * MAX_CHECK_PAGES or total not in (None, count)
                    or not isinstance(batch, list) or len(batch) != min(PAGE_SIZE, count - len(items))):
                raise ForgeError("GitHub did not return a complete check listing")
            total = count
            items.extend(batch)
            named.extend([field(item, listing.sha) for item in batch] if listing.per_item
                         else [field(reply, listing.sha)])
            if len(items) == total:
                break
        else:
            raise ForgeError("GitHub did not return a complete check listing")
        if any(sha != commit for sha in named):  # Compared, never hashed: a non-string is just another commit.
            raise ForgeError("GitHub returned checks for a different commit")
        ids = [field(item, "id") for item in items]
        if any(type(number) is not int or number < 1 for number in ids) or len(set(ids)) != len(ids):
            raise ForgeError("GitHub did not return a complete check listing")
        if any(not isinstance(field(item, key), types) for item in items for key, types in listing.fields.items()):
            raise ForgeError("GitHub returned an invalid check state")
        return [{key: field(item, key) for key in listing.fields} for item in items]

    def checks(self, commit):
        """Report bounded, complete check runs and statuses for an exact head without inferring approval."""
        commit_sha(commit)
        return {"commit": commit, "runs": self._check_pages(commit, CHECK_RUNS),
                "statuses": self._check_pages(commit, STATUSES)}

@dataclass(frozen=True)
class Publication:
    forge: Forge
    branch: str
    base: str
    new_policy: Callable[["Publication", str], None] | None = None

    def __post_init__(self):
        engineer_branch(self.branch)
        branch_ref(self.base)
        if self.branch == self.base:
            raise ForgeError("the publication head and base must differ")

    def _identity(self, row):
        matches = (field(row, "head", "ref") == self.branch and field(row, "base", "ref") == self.base
                   and all(str(field(row, end, "repo", "full_name")).lower() == self.forge.repository.lower()
                           for end in ("head", "base")))
        if not matches:
            raise ForgeError("GitHub did not confirm the requested pull request identity")
        return pull_number(field(row, "number"))

    def status(self, number):
        row = self.forge._request("GET", f"/pulls/{pull_number(number)}")
        if self._identity(row) != number:
            raise ForgeError("GitHub returned a different pull request number")
        state = field(row, "state")
        if state not in ("open", "closed"):
            raise ForgeError("GitHub returned an unknown pull request state")
        merged = field(row, "merged")
        if type(merged) is not bool or (merged and state != "closed"):
            raise ForgeError("GitHub did not establish whether the pull request merged")
        return Pull(number, commit_sha(field(row, "head", "sha")), "merged" if merged else state,
                    commit_sha(field(row, "merge_commit_sha")) if merged else None)

    @property
    def ref(self):
        return f"refs/heads/{self.branch}"

    def _protect_default(self):
        """Protect the default branch against publication."""
        default = self.forge.default_branch()
        if self.branch == default:
            raise ForgeError("the publication branch must not be the current default branch")
        return default

    def _admit_new(self):
        default = self._protect_default()
        if self.new_policy is not None:
            self.new_policy(self, default)

    def base_head(self):
        """Read the recorded base without applying new-publication policy."""
        head = self.forge.remote_head(self.base)
        if head is None:
            raise BaseBranchUnavailable("Restore the configured base branch")
        return head

    def _bound(self):
        """Every pull request from the branch, in any state, as (number, head commit) once its identity is confirmed:
        a retargeted pull request is a refusal, not an absent one."""
        owner = self.forge.repository.split("/")[0]
        rows = self.forge._request("GET", "/pulls",
                                   query={"state": "all", "head": f"{owner}:{self.branch}", "per_page": PAGE_SIZE})
        if not isinstance(rows, list) or len(rows) >= PAGE_SIZE or any(not isinstance(row, dict) for row in rows):
            raise ForgeError("GitHub did not return a complete pull request lookup")
        return [(self._identity(row), commit_sha(field(row, "head", "sha"))) for row in rows]

    @contextmanager
    def _scratch(self, store, runner):
        """A Git that reads only the store's objects: a fresh bare directory with no configuration, refs, remotes,
        grafts or shallow file of its own, the store's object directory, and its original commits (ORIGINAL_OBJECTS).
        No promisor is configured, so a missing object is an error, never a fetch. locate() refuses a store that
        shares another repository (commondir) or names other object stores (alternates)."""
        gitdir, _, why = locate(store, trusted_uids())
        if why:
            raise ForgeError("publication needs a self-contained work store")
        with tempfile.TemporaryDirectory(prefix="engineer-forge-") as temporary:
            scratch = Path(temporary) / "git"
            if not git(runner, scratch, "init", "--quiet", "--bare", "--template=", config=ISOLATED,
                       grouped=True).ok:
                raise ForgeError("could not prepare publication's Git directory")

            def objects(*args, config=ISOLATED, env=None):
                return git(runner, scratch, *args, config=config, grouped=True,
                           env={"GIT_OBJECT_DIRECTORY": str(gitdir / "objects"), **ORIGINAL_OBJECTS, **(env or {})})

            yield objects

    def _prove_push(self, store, runner, objects, commit, previous):
        """Prove the local ref and, for an advance, the relationship to the leased commit."""
        # The store's branch names a commit: the ref alone is read there, then peeled where no fetch can happen.
        named = git(runner, store, "rev-parse", "--verify", "--quiet", self.ref, config=ISOLATED, grouped=True)
        named, head = named.stdout.strip() if named.ok else "", None
        if COMMIT_SHA.fullmatch(named):
            peeled = objects("rev-parse", "--verify", "--quiet", f"{named}^{{commit}}")
            head = peeled.stdout.strip() if peeled.ok else None
        require_commit(head, commit, "the local Engineer branch")
        if previous is not None:
            proof = objects("merge-base", "--is-ancestor", previous, commit)
            if proof.returncode == 1:  # Also when a missing parent cuts the history short: refused either way.
                raise ForgeError("the new commit does not descend from the published tip")
            if not proof.ok:
                raise ForgeError("could not prove the new commit descends from the published tip")

    @contextmanager
    def _checked_push(self, store, runner, commit, previous):
        store = Path(store)
        if private(store):
            raise ForgeError("publication needs a private bare work store")
        with self._scratch(store, runner) as objects:
            self._prove_push(store, runner, objects, commit, previous)
            yield objects

    def _write_head(self, objects, commit, previous):
        pushed = objects("push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no",
                         f"--force-with-lease={self.ref}:{previous or ''}", "--", self.forge.push_url,
                         f"{commit}^{{commit}}:{self.ref}", config=PUSH_CONFIG, env=self.forge.push_environment())
        if not pushed.ok:
            raise ForgeError(f"Git did not confirm publication (exit {pushed.returncode})")

    def push(self, store, runner, commit, *, previous):
        """Advance only from the leased published tip, after proving ancestry in the original objects."""
        commit, previous = commit_sha(commit), commit_sha(previous)
        with self._checked_push(store, runner, commit, previous) as objects:
            self._protect_default()
            remote = self.forge.remote_head(self.branch)
            if remote != commit:
                require_commit(remote, previous, "the remote Engineer branch")
                self._write_head(objects, commit, previous)

    def publish(self, store, runner, commit, title, body, *, previous=None):
        """Adopt a bound PR first, or deliver a checked head and its one PR under the repository lease."""
        commit = commit_sha(commit)
        if previous is not None:
            self.push(store, runner, commit, previous=previous)
            return self.find_or_create(commit, title, body)
        if (existing := self.find(commit)) is not None:
            return existing
        remote = self.forge.remote_head(self.branch)
        if remote != commit:
            require_commit(remote, None, "the remote Engineer branch")
            with self._checked_push(store, runner, commit, None) as objects:
                self._admit_new()
                # The PR may have landed and its ref disappeared during the first lookup/ref read.
                if (existing := self.find(commit)) is not None:
                    return existing
                self._write_head(objects, commit, None)
        return self._create_new(commit, title, body)

    def _find(self):
        rows = self._bound()
        if len(rows) > 1:
            raise ForgeError("the Engineer branch does not identify a unique pull request")
        return self.status(rows[0][0]) if rows else None

    def find(self, commit):
        """Find the PR bound to this head and base, refusing any untested head."""
        commit_sha(commit)
        pull = self._find()
        if pull is not None:
            require_commit(pull.commit, commit, "the pull request")
        return pull

    def _create(self, title, body):
        try:
            row = self.forge._request("POST", "/pulls", data={"head": self.branch, "base": self.base,
                                                                "title": title, "body": body})
        except RateLimited:
            raise  # The server refused creation; keep its explicit throttling classification.
        except HTTPFailure as error:
            if error.code not in {408, 429} and error.code < 500:
                raise
            raise Unconfirmed("GitHub did not confirm pull request creation") from error
        except NoAnswer as error:
            raise Unconfirmed("GitHub did not confirm pull request creation") from error
        try:
            return self.status(self._identity(row))
        except ForgeError as error:
            raise Unconfirmed("GitHub did not confirm the created pull request") from error

    def find_or_create(self, commit, title, body):
        """A deterministic head owns one PR, even after it closes or merges. Never blindly retry a POST."""
        if (existing := self.find(commit)) is not None:
            return existing
        return self._create_new(commit, title, body)

    def _create_new(self, commit, title, body):
        self._admit_new()
        if (existing := self.find(commit)) is not None:
            return existing
        # GitHub's create API takes a branch name, not an expected commit. Read it after the final lookup.
        require_commit(self.forge.remote_head(self.branch), commit, "the published Engineer branch")
        return self._create_or_reconcile(commit, title, body)

    def _create_or_reconcile(self, commit, title, body):
        try:
            pull = self._create(title, body)
        except (Unconfirmed, HTTPFailure) as error:
            if isinstance(error, HTTPFailure) and error.code != 422:
                raise
            # 422 can mean a PR already exists. An empty successful lookup confirms refusal, not uncertainty.
            try:
                pull = self._find()
            except ForgeError as lookup_error:
                raise Unconfirmed("Could not look up the pull request after an unconfirmed create") from lookup_error
            if pull is None:
                raise
        require_commit(pull.commit, commit, "the pull request")
        return pull


def merge_record(pull, objects, *, base_head, tested_head, plan_upstream):
    """Return JSON-ready journal evidence, not an instruction to deploy.

    Read from a work store containing the PR's bound base head obtained from the forge and the tested head. The existing
    PlanStore can persist this as the step result; an altered merge tree calls for new checks before selection.
    """
    if pull.state != "merged" or pull.commit != commit_sha(tested_head):
        raise ForgeError("the forge has not reported a merge of the tested pull request head")
    merged, base, upstream = map(commit_sha, (pull.merged_commit, base_head, plan_upstream))
    if not objects("merge-base", "--is-ancestor", merged, base).ok:
        raise ForgeError("the merged commit is not proved on the pull request's base branch")
    trailer = objects("show", "--no-patch", "--format=%(trailers:key=Upstream-Commit,valueonly,unfold)", merged)
    if not trailer.ok:
        raise ForgeError("could not read the merged commit trailer")
    claims = trailer.stdout.strip().splitlines()
    if claims and claims != [upstream]:
        raise ForgeError("the merged commit trailer does not match the journal's upstream input")
    trees = [objects("rev-parse", "--verify", f"{sha}^{{tree}}") for sha in (tested_head, merged)]
    if any(not result.ok for result in trees):
        raise ForgeError("could not compare the tested and merged trees")
    tested_tree, merged_tree = [commit_sha(result.stdout.strip()) for result in trees]
    matches = tested_tree == merged_tree
    return {"pullRequest": pull.number, "testedHead": tested_head, "mergedCommit": merged,
            "intendedUpstream": upstream, "incorporatedUpstream": upstream if matches else None,
            "upstreamEvidence": ("trailer" if claims else "plan") if matches else None,
            "testedTreeMatches": matches}
