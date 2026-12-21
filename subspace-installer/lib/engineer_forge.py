"""Repository-bound GitHub publication for update plans. No service loads it yet."""

import base64
from dataclasses import dataclass
import http.client
import json
import os
from pathlib import Path
import re
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener

from engineer_git import ISOLATED, ORIGINAL_OBJECTS, git
from engineer_source_cache import private
from engineer_trust import read_trusted, trusted_uids
from fleet_validate import COMMIT_SHA
from github_policy import is_pins_repository

CREDENTIAL = "engineer-forge-token"
TOKEN = re.compile(r"[A-Za-z0-9._-]{1,2048}")
REF = re.compile(r"[A-Za-z0-9][A-Za-z0-9_./-]{0,240}")
MAX_REPLY = 4 * 1024 * 1024
PAGE_SIZE = 100
MAX_CHECK_PAGES = 10
# Publication's Git: HTTPS only, no redirects, credential helpers or tags.
PUSH_CONFIG = (("protocol.allow", "never"), ("protocol.https.allow", "always"), ("http.followRedirects", "false"),
               ("credential.helper", ""), ("push.followTags", "false"))
# Store settings that could route the push, and its token, to another host, past TLS verification or through a
# redirect, under http or any http.<url> subsection: a URL-specific value would beat PUSH_CONFIG's.
ROUTING = frozenset({"proxy", "curloptresolve", "sslverify", "sslcainfo", "sslcapath", "sslbackend",
                     "followredirects"})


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


def require_tested(observed, expected, what):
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
    """One of GitHub's check listings for a commit: where it is, the fields kept with their types, and where each
    item names its commit (item_sha on each item, or None for the reply's own sha)."""
    endpoint: str
    items: str
    query: dict[str, str]
    fields: dict[str, tuple[type, ...]]
    item_sha: str | None


CHECK_RUNS = Listing("check-runs", "check_runs", {"filter": "latest"},
                     {"name": (str,), "status": (str,), "conclusion": (str, type(None))}, "head_sha")
STATUSES = Listing("status", "statuses", {}, {"context": (str,), "state": (str,)}, None)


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
        basic = base64.b64encode(f"x-access-token:{self._token}".encode()).decode()
        return {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": f"http.{self.push_url}.extraHeader",
                "GIT_CONFIG_VALUE_0": f"Authorization: Basic {basic}"}

    def publication(self, branch, base):
        return Publication(self, branch, base)

    @staticmethod
    def _page_rows(reply, listing, commit, expected, seen):
        """One page of a listing, validated and projected: expected items, all for commit, with new ids."""
        items = field(reply, listing.items)
        if not isinstance(items, list) or len(items) != expected:
            raise ForgeError("GitHub did not return a complete check listing")
        named = [field(item, listing.item_sha) for item in items] if listing.item_sha else [field(reply, "sha")]
        if any(sha != commit for sha in named):  # Compared, never hashed: a non-string is just another commit.
            raise ForgeError("GitHub returned checks for a different commit")
        for item in items:
            number = field(item, "id")
            if type(number) is not int or number < 1 or number in seen:
                raise ForgeError("GitHub did not return a complete check listing")
            seen.add(number)
            if any(not isinstance(field(item, key), types) for key, types in listing.fields.items()):
                raise ForgeError("GitHub returned an invalid check state")
        return [{key: field(item, key) for key in listing.fields} for item in items]

    def _check_pages(self, commit, listing):
        rows, seen, total = [], set(), None
        for page in range(1, MAX_CHECK_PAGES + 1):
            reply = self._request("GET", f"/commits/{commit}/{listing.endpoint}",
                                  query={"per_page": PAGE_SIZE, "page": page, **listing.query})
            count = field(reply, "total_count")
            if type(count) is not int or not 0 <= count <= PAGE_SIZE * MAX_CHECK_PAGES or total not in (None, count):
                raise ForgeError("GitHub did not return a complete check listing")
            total = count
            rows.extend(self._page_rows(reply, listing, commit, min(PAGE_SIZE, total - len(rows)), seen))
            if len(rows) == total:
                return rows
        raise ForgeError("GitHub did not return a complete check listing")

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

    def _pulls(self):
        """Every pull request from the branch, in any state: a complete lookup or ForgeError."""
        owner = self.forge.repository.split("/")[0]
        rows = self.forge._request("GET", "/pulls",
                                   query={"state": "all", "head": f"{owner}:{self.branch}", "per_page": PAGE_SIZE})
        if not isinstance(rows, list) or len(rows) >= PAGE_SIZE or any(not isinstance(row, dict) for row in rows):
            raise ForgeError("GitHub did not return a complete pull request lookup")
        return rows

    def _destination(self, store, runner):
        """Refuse store configuration that could send the push, or its token, anywhere but push_url.
        - Git takes the operand as the name of a configured remote first, whatever it looks like: no remote may
          carry that name.
        - Git rewrites a URL by the longest matching url.<base>.insteadOf or pushInsteadOf prefix: no rule may match.
        - A proxy, a curloptResolve entry or a TLS override (ROUTING) under http or http.<url> could reach another
          host: none may be set.
        The store's own configuration, with its includes, is the only one Git reads here (engineer_git.GIT_ENV)."""
        url = self.forge.push_url
        found = git(runner, store, "config", "-z", "--get-regexp", r"^(remote|url|http)\.", config=ISOLATED,
                    grouped=True)
        if found.returncode == 1:
            return  # No such configuration.
        if found.returncode != 0:
            raise ForgeError("could not read the work store's remotes and URL rules")
        for record in filter(None, found.stdout.split("\0")):
            key, _, value = record.partition("\n")
            section, _, rest = key.partition(".")
            name, _, variable = rest.rpartition(".")
            if section == "remote" and name == url:
                raise ForgeError("the work store has a remote named after the publication URL")
            if section == "url" and variable in ("insteadof", "pushinsteadof") and url.startswith(value):
                raise ForgeError("the work store rewrites the publication URL")
            if section == "http" and variable in ROUTING:
                raise ForgeError("the work store sets an HTTP proxy, host resolution, redirect or TLS override")

    def _needs_write(self, store, runner, commit, previous):
        """Every check before the write: True to push, False when the branch is already at commit; refusals raise."""
        if private(store):
            raise ForgeError("publication needs a private bare work store")
        # A commondir would make Git read another repository's config, refs, objects and grafts.
        if any(os.path.lexists(store / name) for name in ("commondir", "shallow", "info/grafts")):
            raise ForgeError("publication needs a self-contained work store with complete, ungrafted history")
        head = git(runner, store, "rev-parse", "--verify", f"{self.ref}^{{commit}}", config=ISOLATED, grouped=True)
        require_tested(head.stdout.strip() if head.ok else None, commit, "the local Engineer branch")
        if previous is not None and not git(runner, store, "merge-base", "--is-ancestor", previous, commit,
                                            config=ISOLATED, env=ORIGINAL_OBJECTS, grouped=True).ok:
            raise ForgeError("the new commit does not descend from the published tip")
        self._destination(store, runner)
        remote = self._published_head()
        if remote == commit:
            return False  # Already published; no second write.
        require_tested(remote, previous, "the remote Engineer branch")
        if previous is None and any(field(row, "head", "sha") != commit for row in self._pulls()):
            raise ForgeError("the Engineer branch name is already bound to another commit")
        return True

    def push(self, store, runner, commit, *, previous=None):
        """Publish commit on the Engineer branch, under the caller's work-store lock, and never rewrite it.

        previous=None creates the branch only, under an empty lease, and refuses a name a pull request already binds
        to another commit (GitHub can delete a merged branch). previous=<sha> moves the branch on from exactly that
        published tip: the lease names it, and commit must descend from it in the store's original objects. A
        matching lease lets Git force the update, so that ancestry check, not the refspec, is what makes it a
        fast-forward. The checks and reviews then run again on the new head."""
        commit = commit_sha(commit)
        previous = None if previous is None else commit_sha(previous)
        store = Path(store)
        if not self._needs_write(store, runner, commit, previous):
            return
        pushed = git(runner, store, "push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no",
                     f"--force-with-lease={self.ref}:{previous or ''}", "--", self.forge.push_url,
                     f"{commit}^{{commit}}:{self.ref}", config=PUSH_CONFIG,
                     env={**ORIGINAL_OBJECTS, **self.forge.push_environment()}, grouped=True)
        if not pushed.ok:
            raise ForgeError(f"Git did not confirm publication (exit {pushed.returncode})")

    def _find(self):
        rows = self._pulls()
        if len(rows) > 1:
            raise ForgeError("the Engineer branch does not identify a unique pull request")
        if not rows:
            return None
        return self.status(self._identity(rows[0]))  # A retargeted PR is a refusal, not an absent PR.

    def _create(self, title, body):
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
            require_tested(self._published_head(), commit, "the published Engineer branch")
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
