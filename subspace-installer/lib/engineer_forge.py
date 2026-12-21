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
from engineer_update_entry import FORGE_CREDENTIAL as CREDENTIAL
from fleet_validate import COMMIT_SHA
from github_policy import is_pins_repository

TOKEN = re.compile(r"[A-Za-z0-9._-]{1,2048}")
REF = re.compile(r"[A-Za-z0-9][A-Za-z0-9_./-]{0,240}")
MAX_REPLY = 4 * 1024 * 1024
PAGE_SIZE = 100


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

    def push(self, store, runner, branch, commit):
        """Fast-forward an Engineer branch at the checked commit, under the caller's work-store lock."""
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
        destination = git(runner, store, "remote", "get-url", "--push", "--all", "engineer-forge",
                          config=config, grouped=True)
        if not head.ok or head.stdout.strip() != commit:
            raise ForgeError("the local Engineer branch no longer names the tested commit")
        if not destination.ok or destination.stdout.splitlines() != [remote]:
            raise ForgeError("the work store rewrites the publication URL")
        # Git configuration from the child environment only. No token in the URL, command, file or diagnostics.
        basic = base64.b64encode(f"x-access-token:{self._token}".encode()).decode()
        environment = {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": f"http.{remote}.extraHeader",
                       "GIT_CONFIG_VALUE_0": f"Authorization: Basic {basic}"}
        pushed = git(runner, store, "push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no",
                     "--", "engineer-forge", f"{commit}:{ref}", config=config, env=environment, grouped=True)
        if not pushed.ok:
            raise ForgeError(f"Git did not confirm publication (exit {pushed.returncode})")

    def publication(self, branch, base):
        return Publication(self, branch, base)

    def checks(self, commit):
        """Report check runs and legacy statuses for this exact head, never infer approval."""
        commit_sha(commit)
        rows = self._request("GET", f"/commits/{commit}/check-runs", query={"per_page": PAGE_SIZE, "filter": "latest"})
        runs = field(rows, "check_runs")
        legacy = self._request("GET", f"/commits/{commit}/status", query={"per_page": PAGE_SIZE})
        statuses = field(legacy, "statuses")
        for reply, items in ((rows, runs), (legacy, statuses)):
            if (not isinstance(items, list) or type(field(reply, "total_count")) is not int
                    or field(reply, "total_count") != len(items) or any(not isinstance(item, dict) for item in items)):
                raise ForgeError("GitHub did not return a complete check listing")
        if field(legacy, "sha") != commit or any(field(run, "head_sha") != commit for run in runs):
            raise ForgeError("GitHub returned checks for a different commit")
        return {"commit": commit,
                "runs": [{key: run.get(key) for key in ("name", "status", "conclusion")} for run in runs],
                "statuses": [{key: row.get(key) for key in ("context", "state")} for row in statuses]}

    def default_head(self):
        branch = branch_ref(field(self._request("GET", ""), "default_branch"))
        row = self._request("GET", f"/git/ref/heads/{quote(branch, safe='')}")
        if field(row, "ref") != f"refs/heads/{branch}" or field(row, "object", "type") != "commit":
            raise ForgeError("GitHub did not establish its default branch head")
        return commit_sha(field(row, "object", "sha"))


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
        if state not in {"open", "closed"}:
            raise ForgeError("GitHub returned an unknown pull request state")
        merged = field(row, "merged")
        if type(merged) is not bool or (merged and state != "closed"):
            raise ForgeError("GitHub did not establish whether the pull request merged")
        return Pull(number, commit_sha(field(row, "head", "sha")), "merged" if merged else state,
                    commit_sha(field(row, "merge_commit_sha")) if merged else None)

    def _find(self):
        owner = self.forge.repository.split("/")[0]
        rows = self.forge._request("GET", "/pulls", query={"state": "all", "head": f"{owner}:{self.branch}",
                                                            "base": self.base, "per_page": PAGE_SIZE})
        if not isinstance(rows, list) or len(rows) >= PAGE_SIZE or any(not isinstance(row, dict) for row in rows):
            raise ForgeError("GitHub did not return a complete pull request lookup")
        if len(rows) > 1:
            raise ForgeError("the Engineer branch does not identify a unique pull request")
        return self.status(self._identity(rows[0])) if rows else None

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
