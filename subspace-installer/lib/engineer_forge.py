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

CREDENTIAL = "engineer-forge-token"
TOKEN = re.compile(r"[A-Za-z0-9._-]{1,2048}")
REPO = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]{1,100}")
REF = re.compile(r"[A-Za-z0-9][A-Za-z0-9_./-]{0,240}")
MAX_REPLY = 4 * 1024 * 1024
PAGE_SIZE = 100


class ForgeError(RuntimeError):
    """The request was refused or its evidence does not establish a safe next step."""


class Unconfirmed(ForgeError):
    """A publication may have taken effect; look it up before doing it again."""


def load_credential_line(etc):
    """Future update unit only. systemd delivers a pre-provisioned secret as a credential."""
    path = Path(etc) / "engineer" / CREDENTIAL
    if not re.fullmatch(r"/[A-Za-z0-9._/-]+", str(path)) or ".." in path.parts:
        raise ForgeError("the forge credential path is not a plain absolute unit path")
    return f"LoadCredential={CREDENTIAL}:{path}"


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
    head: str
    base: str
    commit: str
    state: str
    merged_commit: str | None


def field(row, *path):
    for key in path:
        if not isinstance(row, dict):
            return None
        row = row.get(key)
    return row


class Forge:
    """A single validated repository and a narrowly scoped, in-memory credential."""

    def __init__(self, repository, token, *, opener=None):
        if (not isinstance(repository, str) or not REPO.fullmatch(repository)
                or repository.split("/")[1] in {".", ".."} or repository.endswith(".git")):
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
            if method == "POST" and (code in {408, 422, 429} or code >= 500):
                raise Unconfirmed(f"GitHub did not confirm pull request creation (HTTP {code})") from None
            raise ForgeError(f"GitHub refused the {method} request (HTTP {code})") from None
        except (URLError, OSError, ValueError, http.client.HTTPException):
            if method == "POST":
                raise Unconfirmed("GitHub did not confirm pull request creation") from None
            raise ForgeError("GitHub did not return a readable response") from None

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

    def _matches(self, row, branch, base):
        return (field(row, "head", "ref") == branch and field(row, "base", "ref") == base
                and all(str(field(row, end, "repo", "full_name")).lower() == self.repository.lower()
                        for end in ("head", "base")))

    def _pull(self, row, branch, base):
        number = field(row, "number")
        if not self._matches(row, branch, base) or type(number) is not int or number < 1:
            raise ForgeError("GitHub did not confirm the requested pull request identity")
        state = field(row, "state")
        if state not in {"open", "closed"}:
            raise ForgeError("GitHub returned an unknown pull request state")
        merged = field(row, "merged")
        if type(merged) is not bool or (merged and state != "closed"):
            raise ForgeError("GitHub did not establish whether the pull request merged")
        return Pull(number, branch, base, commit_sha(field(row, "head", "sha")), "merged" if merged else state,
                    commit_sha(field(row, "merge_commit_sha")) if merged else None)

    def status(self, number, branch, base):
        engineer_branch(branch)
        branch_ref(base)
        if type(number) is not int or number < 1:
            raise ForgeError("invalid pull request number")
        pull = self._pull(self._request("GET", f"/pulls/{number}"), branch, base)
        if pull.number != number:
            raise ForgeError("GitHub returned a different pull request number")
        return pull

    def _find(self, branch, base):
        owner = self.repository.split("/")[0]
        rows = self._request("GET", "/pulls", query={"state": "all", "head": f"{owner}:{branch}",
                                                      "base": base, "per_page": PAGE_SIZE})
        if not isinstance(rows, list) or len(rows) >= PAGE_SIZE or any(not isinstance(row, dict) for row in rows):
            raise ForgeError("GitHub did not return a complete pull request lookup")
        numbers = {field(row, "number") for row in rows if self._matches(row, branch, base)
                   and type(field(row, "number")) is int}
        if rows and (len(rows) != len(numbers) or len(numbers) != 1):
            raise ForgeError("the Engineer branch does not identify a unique pull request")
        return self.status(next(iter(numbers)), branch, base) if numbers else None

    def find_or_create(self, branch, base, commit, title, body):
        """A deterministic head owns one PR, even after it closes or merges. Never blindly retry a POST."""
        engineer_branch(branch)
        branch_ref(base)
        commit_sha(commit)
        if branch == base:
            raise ForgeError("the publication head and base must differ")

        def verify(pull):
            if pull.commit != commit:
                raise ForgeError("the pull request no longer names the tested commit")
            return pull

        if found := self._find(branch, base):
            return verify(found)
        try:
            row = self._request("POST", "/pulls", data={"head": branch, "base": base, "title": title, "body": body})
            number = field(row, "number")
            if not self._matches(row, branch, base) or type(number) is not int or number < 1:
                raise Unconfirmed("GitHub did not confirm the created pull request identity")
        except Unconfirmed:
            if found := self._find(branch, base):
                return verify(found)
            raise
        return verify(self.status(number, branch, base))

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
