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


class CredentialUnavailable(ForgeError):
    """A publication credential requires operator correction."""


class PublicationScopeError(ForgeError):
    """The requested repository is not in the recorded publication scope."""


class RetryableForgeError(ForgeError):
    def __init__(self, message, *, retry_after=60):
        super().__init__(message)
        self.retry_after = retry_after


class Unconfirmed(RetryableForgeError):
    """A publication may have taken effect; look it up before doing it again."""


class PushUnconfirmed(Unconfirmed):
    """A transport interruption may have lost the reply to a Git push."""


class PushRejected(ForgeError):
    """Git rejected the write, or failed without evidence that its reply was lost."""


class CreateRejected(ForgeError):
    """GitHub refused creation or never confirmed the bounded read-only reconciliation."""


class VisibilityLag(Unconfirmed):
    """A successful read did not yet report a tested ref or an identified PR."""


class BranchMissing(VisibilityLag):
    """An acknowledged first push is not visible at the Engineer ref."""


class CreateLag(VisibilityLag):
    """A complete lookup did not find the PR after an attempted create; never repeat that POST."""


CREATE_POLLS = 5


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


class RateLimited(NoAnswer):
    """The request was explicitly throttled, not an ambiguous write."""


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
    if any(item.get("code") in ("invalid", "missing", "missing_field") for item in errors):
        return "invalid"
    return None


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
            delay = throttle_delay(error.code, error.headers, response=error)
            validation = create_validation(error) if (method, path, error.code) == ("POST", "/pulls", 422) else None
        finally:
            error.close()
        if delay is not None:
            raise RateLimited(f"GitHub rate limited the request (HTTP {error.code})", retry_after=delay) from None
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
    ambiguous = ("connection closed", "connection reset", "unexpected disconnect", "remote end hung up",
                 "failed to report status", "timed out", "early eof")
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

    def _request(self, method, path, *, query=None, data=None):
        return github_json(self.repository, method, path, token=self._authenticated_token(), opener=self._open,
                           query=query, data=data)

    def default_branch(self):
        """GitHub's reported default branch, apart from the publication naming policy: _main is fine. Only compared,
        or quoted into a path whose ref echo _branch_head checks."""
        name = field(self._request("GET", ""), "default_branch")
        if not isinstance(name, str) or not 0 < len(name) <= 255:
            raise ForgeError("GitHub reported an invalid default branch")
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

    def publication(self, branch, base):
        return Publication(self, branch, base)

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

    def default_head(self):
        return self._branch_head(self.default_branch())


@dataclass(frozen=True)
class Publication:
    forge: Forge
    branch: str
    base: str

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

    def _published_head(self):
        """Immediately before a write: refuse the current default branch, and return the published head (None when
        GitHub has no such branch)."""
        if self.branch == self.forge.default_branch():
            raise ForgeError("the publication branch must not be the current default branch")
        return self.forge.remote_head(self.branch)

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

    def _needs_write(self, store, runner, objects, commit, previous):
        """Every check before the write: True to push, False when the branch is already at commit; refusals raise."""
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
        remote = self._published_head()
        if remote == commit:
            return False  # Already published; no second write.
        require_commit(remote, previous, "the remote Engineer branch")
        if previous is None:
            for _, bound in self._bound():
                require_commit(bound, commit, "a pull request from this branch")
        return True

    def push(self, store, runner, commit, *, previous=None, before_write=None):
        """Publish commit on the Engineer branch, under the caller's work-store lock, and never rewrite it.

        previous=None creates the branch only, under an empty lease, and refuses a name a pull request already binds
        to another commit (GitHub can delete a merged branch). previous=<sha> moves the branch on from exactly that
        published tip: the lease names it, and commit must descend from it in the store's original objects. A
        matching lease lets Git force the update, so that ancestry check, not the refspec, is what makes it a
        fast-forward. The proof and the push run in _scratch, so nothing in the store's configuration, refs or
        history files takes part. The checks and reviews then run again on the new head."""
        commit = commit_sha(commit)
        previous = None if previous is None else commit_sha(previous)
        store = Path(store)
        if private(store):
            raise ForgeError("publication needs a private bare work store")
        with self._scratch(store, runner) as objects:
            if not self._needs_write(store, runner, objects, commit, previous):
                return
            env = self.forge.push_environment()
            if before_write is not None:
                before_write()
            pushed = objects("push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no",
                             f"--force-with-lease={self.ref}:{previous or ''}", "--", self.forge.push_url,
                             f"{commit}^{{commit}}:{self.ref}", config=PUSH_CONFIG, env=env)
        if not pushed.ok:
            raise push_failure(pushed, env.get("GIT_CONFIG_VALUE_0", ""))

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

    def require_head(self, pull, commit, *, delivered=False):
        """Prove the tested head on the bound pull; a lagging open pull is not a stale-head refusal."""
        if pull.state == "open" and pull.commit != commit and (delivered or self._published_head() == commit):
            raise VisibilityLag("The open pull request has not caught up with the published branch")
        require_commit(pull.commit, commit, "the pull request")
        return pull

    def find(self, commit, *, delivered=False, remember=None):
        """Find the PR bound to this head and base, refusing any untested head (or waiting while it lags)."""
        commit_sha(commit)
        pull = self._find(remember)
        return self.require_head(pull, commit, delivered=delivered) if pull is not None else None

    def _create(self, title, body):
        try:
            row = self.forge._request("POST", "/pulls", data={"head": self.branch, "base": self.base,
                                                                "title": title, "body": body})
        except HTTPFailure as error:
            if error.code == 422 and error.validation == "no-commits":
                raise CreateRejected("GitHub refused the pull request: no commits between its base and head. Verify the plan inputs.") from None
            if error.code == 422 and error.validation == "invalid":
                raise CreateRejected("GitHub refused pull request validation. Verify the publication inputs before resetting the plan.") from None
            if error.code != 408 and error.code < 500:
                raise
            raise Unconfirmed("GitHub did not confirm pull request creation") from error
        except RateLimited:
            raise  # An explicit throttle is not ambiguous. Do not send a recovery GET.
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

    def find_or_create(self, commit, title, body, *, delivered=False, remember=None):
        return self.bind(commit, lambda: (title, body), delivered=delivered, remember=remember)

    def bind(self, commit, message, *, delivered=False, remember=None, observing_create=False,
             before_create=None, retry_create=None):
        """A deterministic head owns one PR, even after it closes or merges. Never blindly retry a POST."""
        pull = self.find(commit, delivered=delivered, remember=remember)
        if pull is None:
            if observing_create:
                raise CreateLag("The pull request is not yet visible after an unconfirmed create")
            visible = self._published_head()
            if visible is None:
                raise BranchMissing("The Engineer branch is not visible; it may be missing or the ref read may lag")
            if visible != commit:
                raise VisibilityLag("The Engineer branch does not yet report the tested commit")
            title, body = message()
            if before_create is not None:
                before_create()
            try:
                number = self._create(title, body)
            except RateLimited:
                if retry_create is not None:
                    retry_create()
                raise
            except (Unconfirmed, HTTPFailure) as error:
                if isinstance(error, HTTPFailure) and error.code != 422:
                    if retry_create is not None:
                        retry_create()  # A definite non-validation HTTP refusal is not lost delivery.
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


def merge_record(pull, objects, *, default_head, tested_head, plan_upstream):
    """Return JSON-ready journal evidence, not an instruction to deploy.

    Read from a work store containing the default head obtained from the forge and the tested head. The existing
    PlanStore can persist this as the step result; an altered merge tree calls for new checks before selection.
    """
    if pull.state != "merged" or pull.commit != commit_sha(tested_head):
        raise ForgeError("the forge has not reported a merge of the tested pull request head")
    merged, default, upstream = map(commit_sha, (pull.merged_commit, default_head, plan_upstream))
    if not objects("merge-base", "--is-ancestor", merged, default).ok:
        raise ForgeError("the merged commit is not proved on the fork's default branch")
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
