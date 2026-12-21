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

from engineer_git import git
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


class ForgeError(RuntimeError):
    """The request was refused or its evidence does not establish a safe next step."""


class Unconfirmed(ForgeError):
    """A publication may have taken effect; look it up before doing it again."""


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
        return branch_ref(field(self._request("GET", ""), "default_branch"))

    def _branch_head(self, branch):
        branch_ref(branch)
        row = self._request("GET", f"/git/ref/heads/{quote(branch, safe='')}")
        if field(row, "ref") != f"refs/heads/{branch}" or field(row, "object", "type") != "commit":
            raise ForgeError("GitHub did not establish the requested branch head")
        return commit_sha(field(row, "object", "sha"))

    def _publication_head(self, branch, base, commit, *, allow_missing=False):
        """Verify the immutable ref immediately before publication; only creation may see an absent ref."""
        engineer_branch(branch)
        branch_ref(base)
        if branch == base or branch == self._default_branch():
            raise ForgeError("the publication branch must not be the plan base or current default branch")
        try:
            remote = self._branch_head(branch)
        except HTTPFailure as error:
            if allow_missing and error.code == 404:
                return None
            raise
        if remote != commit:
            raise ForgeError("the remote Engineer branch no longer names the tested commit")
        return remote

    def push(self, store, runner, branch, commit, *, base):
        """Create an immutable Engineer branch at the checked commit, under the caller's work-store lock."""
        branch, commit = engineer_branch(branch), commit_sha(commit)
        store = Path(store)
        if private(store):
            raise ForgeError("publication needs a private bare work store")
        ref = f"refs/heads/{branch}"
        remote = f"https://github.com/{self.repository}.git"
        config = (("protocol.allow", "never"), ("protocol.https.allow", "always"), ("http.followRedirects", "false"),
                  ("credential.helper", ""), ("push.followTags", "false"), ("remote.engineer-forge.url", remote),
                  ("remote.engineer-forge.pushurl", remote), ("remote.engineer-forge.mirror", "false"))
        head = git(runner, store, "rev-parse", "--verify", f"{ref}^{{commit}}", config=config, grouped=True)
        # remote get-url ignores a remote defined only in command-line config. An explicit pushurl disables
        # pushInsteadOf; verify it is unique, and check insteadOf against the identical fetch URL without I/O.
        destinations = git(runner, store, "config", "--get-all", "remote.engineer-forge.pushurl",
                           config=config, grouped=True)
        resolved = git(runner, store, "ls-remote", "--get-url", "--", "engineer-forge", config=config, grouped=True)
        if not head.ok or head.stdout.strip() != commit:
            raise ForgeError("the local Engineer branch no longer names the tested commit")
        if any(not result.ok or result.stdout.splitlines() != [remote] for result in (destinations, resolved)):
            raise ForgeError("the work store rewrites the publication URL")
        if self._publication_head(branch, base, commit, allow_missing=True) is not None:
            return  # The same immutable head is already published; no second write.
        # Git configuration from the child environment only. No token in the URL, command, file or diagnostics.
        basic = base64.b64encode(f"x-access-token:{self._token}".encode()).decode()
        environment = {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": f"http.{remote}.extraHeader",
                       "GIT_CONFIG_VALUE_0": f"Authorization: Basic {basic}"}
        # An empty lease is a creation-only condition. Never replace a ref another writer created.
        pushed = git(runner, store, "push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no",
                     f"--force-with-lease={ref}:", "--", "engineer-forge", f"{commit}^{{commit}}:{ref}",
                     config=config, env=environment, grouped=True)
        if not pushed.ok:
            raise ForgeError(f"Git did not confirm publication (exit {pushed.returncode})")

    def publication(self, branch, base):
        return Publication(self, branch, base)

    def _check_pages(self, commit, endpoint, items_key, *, legacy=False):
        rows, seen, total = [], set(), None
        for page in range(1, MAX_CHECK_PAGES + 1):
            query = {"per_page": PAGE_SIZE, "page": page}
            if not legacy:
                query["filter"] = "latest"
            reply = self._request("GET", f"/commits/{commit}/{endpoint}", query=query)
            count, items = field(reply, "total_count"), field(reply, items_key)
            if (type(count) is not int or not 0 <= count <= PAGE_SIZE * MAX_CHECK_PAGES
                    or (total is not None and count != total) or not isinstance(items, list)
                    or len(items) != min(PAGE_SIZE, count - len(rows))):
                raise ForgeError("GitHub did not return a complete check listing")
            if (legacy and field(reply, "sha") != commit
                    or not legacy and any(field(item, "head_sha") != commit for item in items)):
                raise ForgeError("GitHub returned checks for a different commit")
            for item in items:
                number = field(item, "id")
                if type(number) is not int or number < 1 or number in seen:
                    raise ForgeError("GitHub did not return a complete check listing")
                seen.add(number)
                text_fields = ("context", "state") if legacy else ("name", "status")
                conclusion = field(item, "conclusion")
                if any(not isinstance(field(item, key), str) for key in text_fields) or (
                        not legacy and conclusion is not None and not isinstance(conclusion, str)):
                    raise ForgeError("GitHub returned an invalid check state")
            rows.extend(items)
            total = count
            if len(rows) == total:
                return rows
        raise ForgeError("GitHub did not return a complete check listing")

    def checks(self, commit):
        """Report bounded, complete check runs and statuses for an exact head without inferring approval."""
        commit_sha(commit)
        runs = self._check_pages(commit, "check-runs", "check_runs")
        statuses = self._check_pages(commit, "status", "statuses", legacy=True)
        return {"commit": commit,
                "runs": [{key: run.get(key) for key in ("name", "status", "conclusion")} for run in runs],
                "statuses": [{key: row.get(key) for key in ("context", "state")} for row in statuses]}

    def default_head(self):
        return self._branch_head(self._default_branch())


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
        if not isinstance(state, str) or state not in {"open", "closed"}:
            raise ForgeError("GitHub returned an unknown pull request state")
        merged = field(row, "merged")
        if type(merged) is not bool or (merged and state != "closed"):
            raise ForgeError("GitHub did not establish whether the pull request merged")
        return Pull(number, commit_sha(field(row, "head", "sha")), "merged" if merged else state,
                    commit_sha(field(row, "merge_commit_sha")) if merged else None)

    def _find(self, commit):
        owner = self.forge.repository.split("/")[0]
        rows = self.forge._request("GET", "/pulls", query={"state": "all", "head": f"{owner}:{self.branch}",
                                                            "per_page": PAGE_SIZE})
        if not isinstance(rows, list) or len(rows) >= PAGE_SIZE or any(not isinstance(row, dict) for row in rows):
            raise ForgeError("GitHub did not return a complete pull request lookup")
        if len(rows) > 1:
            raise ForgeError("the Engineer branch does not identify a unique pull request")
        if not rows:
            return None
        number = self._identity(rows[0])  # A retargeted PR is a refusal, not an absent PR.
        if field(rows[0], "head", "sha") != commit:
            raise ForgeError("the pull request no longer names the tested commit")
        return self.status(number)

    def _create(self, commit, title, body):
        self.forge._publication_head(self.branch, self.base, commit)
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
            number = self._identity(row)
            if field(row, "head", "sha") != commit:
                raise ForgeError("the created pull request does not name the tested commit")
            return self.status(number)
        except ForgeError as error:
            raise Unconfirmed("GitHub did not confirm the created pull request") from error

    def find_or_create(self, commit, title, body):
        """A deterministic head owns one PR, even after it closes or merges. Never blindly retry a POST."""
        commit_sha(commit)
        pull = self._find(commit)
        if pull is None:
            try:
                pull = self._create(commit, title, body)
            except (Unconfirmed, HTTPFailure) as error:
                if isinstance(error, HTTPFailure) and error.code != 422:
                    raise
                # 422 can mean a PR already exists. An empty successful lookup confirms refusal, not uncertainty.
                try:
                    pull = self._find(commit)
                except ForgeError as lookup_error:
                    raise Unconfirmed("Could not look up the pull request after an unconfirmed create") from lookup_error
                if pull is None:
                    raise
        if pull.commit != commit:
            raise ForgeError("the pull request no longer names the tested commit")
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
