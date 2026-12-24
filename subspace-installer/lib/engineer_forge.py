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
from github_http import throttle_delay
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


class PublicationScopeError(PublicationPrerequisite):
    """The requested repository is not in the recorded publication scope."""

    def action(self, noun):
        return f"Verify the recorded {noun} publication repository scope: {str(self)[:160]}"


class RetryableForgeError(ForgeError):
    def __init__(self, message, *, retry_after=60):
        super().__init__(message)
        self.retry_after = retry_after


class MergeNotMirrored(RetryableForgeError):
    """The forge reported a merged commit or base head that this run's mirror refresh did not bring in; refresh and
    read again."""


class Unconfirmed(RetryableForgeError):
    """A publication may have taken effect; look it up before doing it again."""


class PushUnconfirmed(Unconfirmed):
    """A transport interruption may have lost the reply to a Git push."""


class PushRejected(ForgeError):
    """Git rejected the write, or failed without evidence that its reply was lost."""


class CreateRejected(ForgeError):
    """GitHub refused creation or never confirmed the bounded read-only reconciliation."""


RECONCILIATION_SECONDS = 3600


class ReconciliationUnavailable(ForgeError):
    def __init__(self):
        super().__init__("Verify the recorded Engineer branch and pull request on GitHub; publication could not be reconciled in time")


class VisibilityLag(Unconfirmed):
    """A successful read did not yet report a tested ref or an identified PR."""


class BranchMissing(VisibilityLag):
    """An acknowledged first push is not visible at the Engineer ref."""


class BranchMoved(VisibilityLag):
    """The last ref read before creating a PR did not return the tested SHA."""


class CreateLag(VisibilityLag):
    """A complete lookup did not find the PR after an attempted create; never repeat that POST."""


CREATE_POLLS = 5
# Fresh write windows after expiry, while the pushed branch still shows the tested commit and no POST was reserved. More
# than one, so a second lag on the next run cannot strand the publication; few, as each one can push no more and POST
# at most once under the shared reservation.
MAX_RECOVERY_WINDOWS = 3


def recovery_windows(count, recovered):
    """The recovery windows a checkpoint has used: a checkpoint from before the count records one as recovered."""
    return max(count, int(bool(recovered)))


class StaleHead(ForgeError):
    """A branch or pull request names a commit other than the expected one."""


class HTTPFailure(ForgeError):
    def __init__(self, code, *, validation=None):
        super().__init__(f"GitHub returned HTTP {code}")
        self.code = code
        self.validation = validation


class NoAnswer(RetryableForgeError):
    """No readable response was received from GitHub."""

    def __init__(self, message="GitHub did not return a readable response", *, retry_after=60):
        super().__init__(message, retry_after=retry_after)


class PushUnavailable(NoAnswer):
    """Git could not establish the connection to send a push."""


class HeadNotVisible(VisibilityLag):
    """The create was refused before GitHub could see the pushed head."""


class RateLimited(NoAnswer):
    """The request was explicitly throttled, not an ambiguous write."""

    def __init__(self, message, *, code=None, retry_after=60):
        super().__init__(message, retry_after=retry_after)
        self.code = code


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class GitHubOpener(Protocol):
    def __call__(self, request: Request, *, timeout: int) -> AbstractContextManager[BinaryIO]: ...


def direct_opener():
    return build_opener(ProxyHandler({}), NoRedirect()).open


def create_validation(response):
    """Classify a bounded 422 body, never keeping or reporting its untrusted text."""
    try:
        raw = response.read(8193)
        row = json.loads(raw) if len(raw) <= 8192 else None
    except (OSError, ValueError, RecursionError, AttributeError, http.client.HTTPException):
        return None
    if not isinstance(row, dict):
        return None
    errors = row.get("errors")
    errors = [item for item in errors if isinstance(item, dict)] if isinstance(errors, list) else []
    messages = [row.get("message"), *(item.get("message") for item in errors)]
    messages = [text.strip().lower() for text in messages if isinstance(text, str)]
    if any(text.startswith("a pull request already exists") for text in messages):
        return "duplicate"
    if any(text.startswith("no commits between") for text in messages):
        return "no-commits"
    if errors and all(item.get("field") == "head" and item.get("code") == "invalid" for item in errors):
        return "head-lag"
    if any(item.get("code") in ("invalid", "missing", "missing_field") for item in errors):
        return "invalid"
    return None


def github_json(repository, method, path, *, opener: GitHubOpener, token=None, query=None, data=None,
                require_unpaginated=False):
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
            # A Link header on the first page makes this lookup insufficient
            # to prove absence. Do not follow a server-supplied URL.
            if require_unpaginated and any(name.lower() == "link" for name in (getattr(reply, "headers", None) or ())):
                raise ForgeError("GitHub returned a paginated pull request lookup")
            raw = reply.read(MAX_REPLY + 1)
            if len(raw) > MAX_REPLY:
                raise ValueError
            return json.loads(raw)
    except HTTPError as error:
        try:
            delay = throttle_delay(error.code, error.headers, response=error)
            validation = create_validation(error) if (method, path, error.code) == ("POST", "/pulls", 422) else None
        finally:
            error.close()
        if delay is not None:
            raise RateLimited(f"GitHub rate limited the request (HTTP {error.code})", code=error.code,
                              retry_after=delay) from None
        raise HTTPFailure(error.code, validation=validation) from None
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


def push_failure(result, authorization):
    """Classify Git's porcelain status before considering loss-of-reply diagnostics."""
    output = (result.stdout or "") + "\n" + (result.stderr or "")
    encoded = authorization.removeprefix("Authorization: Basic ")
    if encoded and encoded != authorization:
        output = output.replace(encoded, "[redacted]")
        _, _, token = base64.b64decode(encoded).decode().partition(":")
        if token:
            output = output.replace(token, "[redacted]")
    lines = output.splitlines()
    rejected = ("[rejected]", "[remote rejected]", "gh013", "protected branch", "pre-receive hook",
                "permission", "refusing to allow", "stale info", "authentication failed", "write access")
    definite = next((line for line in lines if any(word in line.lower() for word in rejected)), "")
    unavailable = ("could not resolve host", "failed to connect to", "connection refused", "network is unreachable")
    if not definite and any(word in output.lower() for word in unavailable):
        return PushUnavailable("Git could not connect to publish the Engineer branch")
    ambiguous = ("connection closed", "connection reset", "unexpected disconnect", "remote end hung up",
                 "failed to report status", "timed out", "early eof")
    if not definite and re.search(r"(?:returned error:|HTTP)\s*(?:408|429|5[0-9]{2})\b", output, re.I):
        return PushUnconfirmed("Git reported a temporary HTTP failure during publication")
    if not definite and (result.returncode == 124 or any(word in output.lower() for word in ambiguous)):
        return PushUnconfirmed(f"Git did not confirm publication (exit {result.returncode})")
    detail = definite or next((line for line in reversed(lines) if line.strip()), f"exit {result.returncode}")
    # Git gets the credential only in a header; don't surface header values, URL userinfo, or terminal controls.
    detail = re.sub(r"(?i)authorization:\s*.*|(?<=://)[^/\s@]+@|\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+",
                    "[redacted]", detail)
    detail = "".join(c if c.isprintable() else " " for c in detail)[:160].strip()
    return PushRejected(f"Correct the Git publication refusal (exit {result.returncode}): {detail}")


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

    def __init__(self, repository, token, *, opener=None, writer=True):
        if not is_pins_repository(repository):
            raise ForgeError("expected a GitHub owner/repository name")
        if not callable(token):
            self._checked_token(token)
        self.repository = repository
        self._writer = writer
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
        return Forge._checked_token(token.removesuffix("\n"))

    @staticmethod
    def _checked_token(token):
        if not isinstance(token, str) or not TOKEN.fullmatch(token):
            raise CredentialUnavailable("the forge credential is missing or invalid")
        return token

    def _authenticated_token(self):
        if callable(self._token):
            self._token = self._checked_token(self._token())
        return self._token

    def _request(self, method, path, *, query=None, data=None, require_unpaginated=False):
        return github_json(self.repository, method, path, token=self._authenticated_token(), opener=self._open,
                           query=query, data=data, require_unpaginated=require_unpaginated)

    def publication_repository(self):
        """Identify the repository independently of its mutable owner and name."""
        row = self._request("GET", "")
        identity = field(row, "id")
        if (type(identity) is not int or not 0 < identity < 2**63
                or str(field(row, "full_name")).lower() != self.repository.lower()):
            raise ForgeError("GitHub did not confirm the publication repository identity")
        return identity, self._default_branch(row)

    def default_branch(self):
        return self._default_branch(self._request("GET", ""))

    @staticmethod
    def _default_branch(row):
        """GitHub's reported default branch, apart from the publication naming policy: _main is fine. Only compared,
        or quoted into a path whose ref echo _branch_head checks."""
        name = field(row, "default_branch")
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

    @property
    def observing(self):
        return self._writer is not True

    def require_writer(self):
        if self.observing:
            raise RetryableForgeError("Waiting for the designated fleet to publish the tested branch and pull request")

    def push_environment(self):
        """Git configuration for the child's environment only. No token in the URL, command, file or diagnostics."""
        basic = base64.b64encode(f"x-access-token:{self._authenticated_token()}".encode()).decode()
        return {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": f"http.{self.push_url}.extraHeader",
                "GIT_CONFIG_VALUE_0": f"Authorization: Basic {basic}"}

    def publication(self, branch, base, *, new_policy: Callable[["Publication", str], None] | None = None, plans=None):
        return Publication(self, branch, base, new_policy, plans)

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

    plans: object = None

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

    def _protect_default(self, default=None):
        """Protect the default branch against publication."""
        if default is None:
            default = self.forge.default_branch()
        if self.branch == default:
            raise ForgeError("the publication branch must not be the current default branch")
        return default

    def _admit_new(self, default=None):
        default = self._protect_default(default)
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
                                   query={"state": "all", "head": f"{owner}:{self.branch}", "per_page": PAGE_SIZE},
                                   require_unpaginated=True)
        if not isinstance(rows, list) or len(rows) >= PAGE_SIZE or any(not isinstance(row, dict) for row in rows):
            raise ForgeError("GitHub did not return a complete pull request lookup")
        bound = [(self._identity(row), commit_sha(field(row, "head", "sha"))) for row in rows]
        if bound and self.plans is not None:
            # Adopted PRs also exclude a later create, even if a stale
            # all-state listing hides them from a replacement plan.
            identity = field(rows[0], "head", "repo").get("id")
            if type(identity) is not int or not 0 < identity < 2**63:
                identity = 0  # As for migrated receipts without a repository ID.
            self.plans.adopt_create(identity, self.branch)
        return bound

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

    def _write_head(self, objects, commit, previous, before_write):
        env = self.forge.push_environment()
        if before_write is not None:
            before_write()
        pushed = objects("push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no",
                         f"--force-with-lease={self.ref}:{previous or ''}", "--", self.forge.push_url,
                         f"{commit}^{{commit}}:{self.ref}", config=PUSH_CONFIG, env=env)
        if not pushed.ok:
            raise push_failure(pushed, env.get("GIT_CONFIG_VALUE_0", ""))

    def push(self, store, runner, commit, *, previous=None, before_write=None, remember=None):
        """Adopt a bound first PR or write under the original empty/ancestry-proved ref lease."""
        commit = commit_sha(commit)
        previous = commit_sha(previous) if previous is not None else None
        if previous is None and (existing := self.find(commit, remember=remember)) is not None:
            return existing
        # A peer must not record a delivered push just because the branch exists.
        # Its first evidence is the writer's matching pull, even after a crash between push and POST.
        self.forge.require_writer()
        with self._checked_push(store, runner, commit, previous) as objects:
            remote = self.forge.remote_head(self.branch)
            if remote == commit:
                self._protect_default()
                return None
            require_commit(remote, previous, "the remote Engineer branch")
            if previous is None:
                self._admit_new()
                # The PR may have landed and its ref disappeared during the first lookup/ref read.
                if (existing := self.find(commit, remember=remember)) is not None:
                    return existing
            else:
                self._protect_default()
            self._write_head(objects, commit, previous, before_write)

    def _find(self, remember=None):
        rows = self._bound()
        if len(rows) > 1:
            raise ForgeError("the Engineer branch does not identify a unique pull request")
        if not rows:
            return None
        number = rows[0][0]
        if remember is not None:
            remember(number)
        return self.pending_status(number)

    def confirm_delivery(self, pull, commit, *, previous=None):
        """A repair can expose its previous tested head until both GitHub reads converge."""
        if pull.commit == commit:
            return pull
        if pull.state != "open" or self.forge.remote_head(self.branch) not in (None, commit, previous):
            raise PushRejected(f"Review pull request #{pull.number} and restore the tested Engineer branch; the head changed")
        raise VisibilityLag(f"Pull request #{pull.number} does not yet show the tested head")

    def require_head(self, pull, commit, *, delivered=False):
        """Prove the tested head on the bound pull; a lagging open pull is not a stale-head refusal."""
        if pull.state == "open" and pull.commit != commit and (delivered or self.forge.remote_head(self.branch) == commit):
            raise VisibilityLag("The open pull request has not caught up with the published branch")
        require_commit(pull.commit, commit, "the pull request")
        return pull

    def find(self, commit, *, delivered=False, remember=None):
        """Find the PR bound to this head and base, refusing any untested head (or waiting while it lags)."""
        commit_sha(commit)
        # A writer records an uncertain POST's number immediately. A peer has no write
        # to reconcile and must only bind a number after verifying the tested head.
        observing = self.forge.observing
        pull = self._find(None if observing else remember)
        if pull is None:
            return None
        self.require_head(pull, commit, delivered=delivered)
        if observing and remember is not None:
            remember(pull.number)
        return pull

    def first_create_window(self, commit, now, *, pushed, posted, windows):
        """A fresh write window after expiry, when a push was attempted, no POST was ever reserved and no pull request is
        known (posted false), and the branch still shows the tested commit: after a lost push reply, a crash before the
        POST, or a ref read that lagged behind the push. Recorded polls do not prevent it. At most MAX_RECOVERY_WINDOWS;
        never for a create intent.

        Persist the returned fields together. The normal all-state search, reservation and
        final branch check still run before writing. A peer can only observe.
        """
        if not pushed or posted or windows >= MAX_RECOVERY_WINDOWS or self.forge.observing:
            return None
        try:
            if self.forge.remote_head(self.branch) != commit_sha(commit):
                return None
        except RetryableForgeError:
            return None  # The existing PR may still be readable through recover().
        return dict(delivered=True, create_recovered=True, recovery_windows=windows + 1, reconcile_started=now,
                    reconcile_passes=1)

    def recover(self, number, commit):
        """After the write window, only an existing PR at the tested commit can resume the step."""
        try:
            pull = self.pending_status(number) if number is not None else self.find(commit, delivered=True)
        except RetryableForgeError:
            raise ReconciliationUnavailable() from None
        if pull is None or pull.commit != commit:
            raise ReconciliationUnavailable()
        return pull

    def _create(self, title, body):
        try:
            row = self.forge._request("POST", "/pulls", data={"head": self.branch, "base": self.base,
                                                                "title": title, "body": body})
        except RateLimited:
            raise  # The server refused creation; keep its explicit throttling classification.
        except HTTPFailure as error:
            if error.code == 422 and error.validation == "no-commits":
                raise CreateRejected("GitHub refused the pull request: no commits between its base and head. Verify the plan inputs.") from None
            if error.code == 422 and error.validation == "head-lag":
                raise HeadNotVisible("GitHub cannot yet resolve the pushed pull request head") from None
            if error.code == 422 and error.validation == "invalid":
                raise CreateRejected("GitHub refused pull request validation. Verify the publication inputs before resetting the plan.") from None
            if error.code != 408 and error.code < 500:
                raise
            raise Unconfirmed("GitHub did not confirm pull request creation") from error
        except NoAnswer as error:
            raise Unconfirmed("GitHub did not confirm pull request creation", retry_after=error.retry_after) from error
        try:
            return self._identity(row)
        except ForgeError as error:
            raise Unconfirmed("GitHub did not confirm the created pull request") from error

    def pending_status(self, number):
        """Read an identified PR even if its numbered read is not yet visible."""
        try:
            return self.status(number)
        except HTTPFailure as error:
            if error.code != 404:
                raise
            raise VisibilityLag(f"Pull request #{number} is not yet visible") from None

    def bind(self, commit, message, *, creation, delivered=False, remember=None):
        """Both consumers must use the all-state branch lookup before any POST, regardless of their checkpoint flags.

        An ambiguous POST can outlive a temporarily empty listing: the reservation forbids another create until
        read-only reconciliation finds it. A known pull number is followed without entering this create path.
        """
        pull = self.find(commit, delivered=delivered, remember=remember)
        if pull is None:
            if creation.attempted:
                raise CreateLag("The pull request is not yet visible after an unconfirmed create")
            self.forge.require_writer()
            identity, default = self.forge.publication_repository()
            self._admit_new(default)
            if (existing := self.find(commit, delivered=delivered, remember=remember)) is not None:
                return existing
            title, body = message()
            if not creation.reserve(identity, self.branch):
                raise CreateLag("A previous plan attempted this pull request. Waiting for GitHub to show it.")

            # GitHub takes a branch name. Do all preparation and durable
            # writes before the last ref read. No POST on a failed read.
            try:
                visible = self.forge.remote_head(self.branch)
                if visible is None:
                    raise BranchMissing("The Engineer branch is not visible; it may be missing or the ref read may lag")
                if visible != commit:
                    raise BranchMoved("The Engineer branch does not yet report the tested commit")
                creation.before_send()
            except Exception:
                creation.refused(identity, self.branch)
                raise
            try:
                number = self._create(title, body)
            except (RateLimited, CreateRejected, HeadNotVisible):
                creation.refused(identity, self.branch)
                raise
            except (Unconfirmed, HTTPFailure) as error:
                if isinstance(error, HTTPFailure) and error.code != 422:
                    creation.refused(identity, self.branch)  # A definite non-validation HTTP refusal is not lost delivery.
                    raise
                try:
                    pull = self._find(remember)  # Typed retryable reads keep their original delay.
                except HTTPFailure as lookup_error:
                    if lookup_error.code < 500:
                        raise
                    raise Unconfirmed("Could not look up the pull request after an unconfirmed create") from lookup_error
                if pull is None:
                    raise CreateLag("The pull request is not yet visible after an unconfirmed create") from error
            else:
                if remember is not None:
                    remember(number)
                pull = self.pending_status(number)
        return self.require_head(pull, commit, delivered=delivered)


def merge_record(pull, objects, *, base_head, tested_head, plan_upstream):
    """Return JSON-ready journal evidence, not an instruction to deploy.

    Read from a work store containing the PR's bound base head obtained from the forge and the tested head. The existing
    PlanStore can persist this as the step result; an altered merge tree calls for new checks before selection.
    """
    if pull.state != "merged" or pull.commit != commit_sha(tested_head):
        raise ForgeError("the forge has not reported a merge of the tested pull request head")
    merged, base, upstream = map(commit_sha, (pull.merged_commit, base_head, plan_upstream))
    # Both are read live after the refresh, so a squash or a later base commit can land in between.
    if any(not objects("cat-file", "-e", f"{sha}^{{commit}}").ok for sha in (merged, base)):
        raise MergeNotMirrored("the merged commit or the base head is not in the refreshed mirror yet")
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
