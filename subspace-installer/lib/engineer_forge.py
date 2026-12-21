"""Repository-bound GitHub publication for update plans. No service loads it yet."""

import base64
from collections.abc import Callable
from dataclasses import dataclass
import http.client
import json
import os
from pathlib import Path
import re
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener

from engineer_git import git
from engineer_source_cache import private
from engineer_trust import read_trusted, trusted_uids
from fleet_validate import COMMIT_SHA
from github_policy import is_pins_repository

CREDENTIAL = "engineer-forge-token"
TOKEN = re.compile(r"[A-Za-z0-9._-]{1,2048}")
REF = re.compile(r"[A-Za-z0-9][A-Za-z0-9_./-]{0,240}")
# Any branch name Git accepts, as GitHub may report for the default branch: wider than the names the Engineer uses.
GIT_BRANCH = re.compile(r"[^\x00-\x20\x7f~^:?*\[\\]{1,255}")
MAX_REPLY = 4 * 1024 * 1024
PAGE_SIZE = 100
MAX_CHECK_PAGES = 10


class ForgeError(RuntimeError):
    """The request was refused or its evidence does not establish a safe next step."""


class Unconfirmed(ForgeError):
    """A publication may have taken effect; look it up before doing it again."""


class StaleHead(ForgeError):
    """A branch or pull request names a commit other than the tested one."""


class HTTPFailure(ForgeError):
    def __init__(self, code):
        super().__init__(f"GitHub returned HTTP {code}")
        self.code = code


class NoAnswer(ForgeError):
    """No readable response was received from GitHub."""


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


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


def default_branch_name(value):
    """GitHub's reported default branch: any valid Git branch name, checked apart from the publication naming
    policy, so an unusual default branch (_main) never blocks publication elsewhere."""
    if (not isinstance(value, str) or not GIT_BRANCH.fullmatch(value) or value.startswith(("-", "/"))
            or value.endswith((".", "/", ".lock")) or ".." in value or "//" in value or "@{" in value):
        raise ForgeError("GitHub reported an invalid default branch")
    return value


def publication_pair(branch, base):
    """The one check of a publication's names: an Engineer branch, a valid base, and not the same branch."""
    engineer_branch(branch)
    branch_ref(base)
    if branch == base:
        raise ForgeError("the publication head and base must differ")
    return branch, base


def require_tested(observed, commit, what):
    """observed, if it is the tested commit; StaleHead otherwise."""
    if observed != commit:
        raise StaleHead(f"{what} no longer names the tested commit")
    return observed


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
    """One of GitHub's check listings for a commit: where it is, the fields kept with their types, and the commits
    a reply names."""
    endpoint: str
    items: str
    query: dict
    fields: dict
    commits: Callable[[dict, list], set]


CHECK_RUNS = Listing("check-runs", "check_runs", {"filter": "latest"},
                     {"name": (str,), "status": (str,), "conclusion": (str, type(None))},
                     lambda reply, items: {field(item, "head_sha") for item in items})
STATUSES = Listing("status", "statuses", {}, {"context": (str,), "state": (str,)},
                   lambda reply, items: {field(reply, "sha")})


class Forge:
    """A single validated repository and a narrowly scoped, in-memory credential."""

    def __init__(self, repository, token, *, opener=None):
        if not is_pins_repository(repository):
            raise ForgeError("expected a GitHub owner/repository name")
        if not isinstance(token, str) or not TOKEN.fullmatch(token):
            raise ForgeError("the forge credential is missing or invalid")
        self.repository = repository
        self._token = token
        self._open = opener or build_opener(NoRedirect()).open

    @classmethod
    def from_systemd(cls, repository, directory=None):
        directory = os.environ.get("CREDENTIALS_DIRECTORY") if directory is None else directory
        if not directory:
            raise ForgeError("the update service has no forge credential directory")
        token, why = read_trusted(Path(directory) / CREDENTIAL, trusted_uids(), max_bytes=2049)
        if why or token is None:
            raise ForgeError("the update service cannot read its forge credential")
        return cls(repository, token.removesuffix("\n"))

    def _request(self, method, path, *, query=None, data=None):
        url = f"https://api.github.com/repos/{self.repository}{path}"
        if query:
            url += "?" + urlencode(query)
        request = Request(url, method=method, data=json.dumps(data).encode() if data is not None else None,
                          headers={"Authorization": f"Bearer {self._token}", "Accept": "application/vnd.github+json",
                                   "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json",
                                   "User-Agent": "subspace-engineer"})
        try:
            with self._open(request, timeout=30) as reply:
                raw = reply.read(MAX_REPLY + 1)
                if len(raw) > MAX_REPLY:
                    raise ValueError
                return json.loads(raw)
        except HTTPError as error:
            code = error.code
            error.close()
            raise HTTPFailure(code) from None
        except (URLError, OSError, ValueError, http.client.HTTPException):
            raise NoAnswer("GitHub did not return a readable response") from None

    def _default_branch(self):
        return default_branch_name(field(self._request("GET", ""), "default_branch"))

    def _branch_head(self, branch):
        row = self._request("GET", f"/git/ref/heads/{quote(branch, safe='')}")
        if field(row, "ref") != f"refs/heads/{branch}" or field(row, "object", "type") != "commit":
            raise ForgeError("GitHub did not establish the requested branch head")
        return commit_sha(field(row, "object", "sha"))

    def _remote_head(self, branch):
        """The commit the published branch names, or None when GitHub has no such branch."""
        try:
            return self._branch_head(branch)
        except HTTPFailure as error:
            if error.code == 404:
                return None
            raise

    def _guard(self, branch, base):
        """Refuse the plan base and the current default branch, by name, immediately before a write."""
        publication_pair(branch, base)
        if branch == self._default_branch():
            raise ForgeError("the publication branch must not be the current default branch")

    def _pulls(self, branch):
        """Every pull request from branch, in any state: a complete lookup or ForgeError."""
        owner = self.repository.split("/")[0]
        rows = self._request("GET", "/pulls",
                             query={"state": "all", "head": f"{owner}:{branch}", "per_page": PAGE_SIZE})
        if not isinstance(rows, list) or len(rows) >= PAGE_SIZE or any(not isinstance(row, dict) for row in rows):
            raise ForgeError("GitHub did not return a complete pull request lookup")
        return rows

    def _destination(self, store, runner, url, config):
        """Refuse a store whose configuration would send a push for url anywhere else: Git rewrites a URL by the
        longest matching url.<base>.insteadOf or pushInsteadOf prefix, so none may match. The store's own
        configuration is the only one Git reads here (engineer_git.GIT_ENV)."""
        rules = git(runner, store, "config", "--get-regexp", r"^url\..*\.(insteadof|pushinsteadof)$",
                    config=config, grouped=True)
        resolved = git(runner, store, "ls-remote", "--get-url", "--", url, config=config, grouped=True)
        if rules.returncode not in (0, 1) or not resolved.ok:
            raise ForgeError("could not read the work store's URL rules")
        prefixes = [line.partition(" ")[2] for line in rules.stdout.splitlines()] if rules.returncode == 0 else []
        if any(url.startswith(prefix) for prefix in prefixes) or resolved.stdout.splitlines() != [url]:
            raise ForgeError("the work store rewrites the publication URL")

    def push(self, store, runner, branch, commit, *, base, previous=None):
        """Publish commit on an Engineer branch, under the caller's work-store lock, and never rewrite one.

        previous=None creates the branch only, under an empty lease, and refuses a name a pull request already binds
        to another commit (GitHub can delete a merged branch). previous=<sha> fast-forwards the branch from exactly
        that published tip: the lease names it, and commit must descend from it. Publication's checks and reviews
        then run again on the new head. Push stays on Forge because it needs the store, the runner and the
        credential, and the fork and deployment repository steps publish before any pull request exists."""
        branch, _ = publication_pair(branch, base)
        commit = commit_sha(commit)
        previous = None if previous is None else commit_sha(previous)
        store = Path(store)
        if private(store):
            raise ForgeError("publication needs a private bare work store")
        ref = f"refs/heads/{branch}"
        url = f"https://github.com/{self.repository}.git"
        config = (("protocol.allow", "never"), ("protocol.https.allow", "always"), ("http.followRedirects", "false"),
                  ("credential.helper", ""), ("push.followTags", "false"))
        head = git(runner, store, "rev-parse", "--verify", f"{ref}^{{commit}}", config=config, grouped=True)
        require_tested(head.stdout.strip() if head.ok else None, commit, "the local Engineer branch")
        if previous is not None and not git(runner, store, "merge-base", "--is-ancestor", previous, commit,
                                            config=config, grouped=True).ok:
            raise ForgeError("the new commit does not descend from the published tip")
        self._destination(store, runner, url, config)
        self._guard(branch, base)
        remote = self._remote_head(branch)
        if remote == commit:
            return  # Already published; no second write.
        if remote != previous:
            raise StaleHead("the remote Engineer branch is not at the expected published tip")
        if previous is None and any(field(row, "head", "sha") != commit for row in self._pulls(branch)):
            raise ForgeError("the Engineer branch name is already bound to another commit")
        # Git configuration from the child environment only. No token in the URL, command, file or diagnostics.
        basic = base64.b64encode(f"x-access-token:{self._token}".encode()).decode()
        environment = {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": f"http.{url}.extraHeader",
                       "GIT_CONFIG_VALUE_0": f"Authorization: Basic {basic}"}
        # The lease is the published tip (empty: creation only); without + the refspec is a fast-forward only.
        pushed = git(runner, store, "push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no",
                     f"--force-with-lease={ref}:{previous or ''}", "--", url, f"{commit}^{{commit}}:{ref}",
                     config=config, env=environment, grouped=True)
        if not pushed.ok:
            raise ForgeError(f"Git did not confirm publication (exit {pushed.returncode})")

    def publication(self, branch, base):
        return Publication(self, branch, base)

    def _check_pages(self, commit, listing):
        rows, seen, total = [], set(), None
        for page in range(1, MAX_CHECK_PAGES + 1):
            reply = self._request("GET", f"/commits/{commit}/{listing.endpoint}",
                                  query={"per_page": PAGE_SIZE, "page": page, **listing.query})
            count, items = field(reply, "total_count"), field(reply, listing.items)
            bounded = type(count) is int and 0 <= count <= PAGE_SIZE * MAX_CHECK_PAGES
            stable = total is None or count == total
            full = bounded and isinstance(items, list) and len(items) == min(PAGE_SIZE, count - len(rows))
            if not (bounded and stable and full):
                raise ForgeError("GitHub did not return a complete check listing")
            if listing.commits(reply, items) - {commit}:
                raise ForgeError("GitHub returned checks for a different commit")
            for item in items:
                number = field(item, "id")
                if type(number) is not int or number < 1 or number in seen:
                    raise ForgeError("GitHub did not return a complete check listing")
                seen.add(number)
                if any(not isinstance(field(item, key), types) for key, types in listing.fields.items()):
                    raise ForgeError("GitHub returned an invalid check state")
            rows.extend({key: item[key] for key in listing.fields} for item in items)
            total = count
            if len(rows) == total:
                return rows
        raise ForgeError("GitHub did not return a complete check listing")

    def checks(self, commit):
        """Report bounded, complete check runs and statuses for an exact head without inferring approval."""
        commit_sha(commit)
        return {"commit": commit, "runs": self._check_pages(commit, CHECK_RUNS),
                "statuses": self._check_pages(commit, STATUSES)}

    def default_head(self):
        return self._branch_head(self._default_branch())


@dataclass(frozen=True)
class Publication:
    forge: Forge
    branch: str
    base: str

    def __post_init__(self):
        publication_pair(self.branch, self.base)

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

    def _find(self):
        rows = self.forge._pulls(self.branch)
        if len(rows) > 1:
            raise ForgeError("the Engineer branch does not identify a unique pull request")
        if not rows:
            return None
        return self.status(self._identity(rows[0]))  # A retargeted PR is a refusal, not an absent PR.

    def _create(self, commit, title, body):
        self.forge._guard(self.branch, self.base)
        if self.forge._remote_head(self.branch) != commit:
            raise StaleHead("the Engineer branch is not published at the tested commit")
        try:
            row = self.forge._request("POST", "/pulls", data={"head": self.branch, "base": self.base,
                                                                "title": title, "body": body})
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
        commit_sha(commit)
        pull = self._find()
        if pull is None:
            try:
                pull = self._create(commit, title, body)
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
        require_tested(pull.commit, commit, "the pull request")
        return pull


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
