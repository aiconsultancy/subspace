"""Read the deployment merge, changed paths and check receipts without advancing a plan."""

from enum import Enum
import os

from engineer_checks import CheckReceipt
from engineer_deploy_repo import FLEET_INPUTS, PINS
from fleet_validate import COMMIT_SHA
from git_source import remote_key

TAIL = 1000  # characters of a failed check's output kept in the step's result
PASSED = {"success", "neutral", "skipped"}  # check run conclusions that pass the head
# Check run conclusions that fail the head and call for a repair. Any other (cancelled, stale) proves nothing.
FAILURES = {"failure", "timed_out", "action_required", "startup_failure"}


def selected_revision(entry, repository):
    return (isinstance(entry, dict) and isinstance(repository, str) and bool(repository)
            and entry.get("repository") == repository and isinstance(entry.get("commit"), str)
            and COMMIT_SHA.fullmatch(entry["commit"]))


def recorded_revision(entry, repository):
    """Existing receipts can spell the installed repository with a different supported transport."""
    if not isinstance(entry, dict) or not selected_revision(entry, entry.get("repository")):
        return False
    expected = remote_key(repository)
    return expected is not None and remote_key(entry["repository"]) == expected


def history_key(prior):
    """Validate both complete snapshots before using either to authorise another publication."""
    if not isinstance(prior.selected, dict) or not isinstance(prior.base, dict):
        return None
    deployment = prior.selected.get("deployment")
    components = prior.selected.get("components")
    if (not isinstance(prior.base.get("deployment"), dict)
            or not recorded_revision(prior.base["deployment"], prior.base["deployment"].get("repository"))
            or not recorded_revision(deployment, prior.base["deployment"].get("repository"))
            or not isinstance(prior.base.get("components"), dict)
            or not isinstance(components, dict)
            or prior.base["components"].keys() != {"subspace", "stargate"}
            or components.keys() != prior.base["components"].keys()
            or any(not isinstance(entry, dict) or not recorded_revision(entry, entry.get("repository"))
                   or not recorded_revision(components.get(name), entry.get("repository"))
                   for name, entry in prior.base["components"].items())):
        return None
    return remote_key(prior.base["deployment"]["repository"])

class PublicationState(Enum):
    NO_PRIOR_CREATE = "no-prior-create"
    RECONCILED = "reconciled"
    WITHDRAWN = "withdrawn"
    RETRY = "retry"
    NEEDS_OPERATOR = "needs-operator"


def merge_currentness(objects, pull, tip):
    return selection_currentness(objects, pull.merged_commit, tip, merged_pull=True)


# Runtime inputs from the deployment template and the destinations of agent-kit sync.
DEPLOYMENT_INPUTS = (PINS, FLEET_INPUTS, "scripts", "agent-kit", ".agents/skills", ".claude/skills",
                     "fleet", "desktop", "hosting", ".github", ".codex", ".gitignore", ".mcp.json",
                     "AGENTS.md", "CLAUDE.md", "opencode.json")


def selection_currentness(objects, merged, tip, *, merged_pull=False):
    if not merged_pull and merged == tip:
        return PublicationState.RECONCILED, None
    shallow = objects("rev-parse", "--is-shallow-repository")
    if not shallow.ok or shallow.stdout.strip() != "false":
        return PublicationState.RETRY, "Fetch the complete deployment default history"
    # Walk the tip, not the merge object: a removed merge need not have been fetched at all.
    ancestry = objects("rev-list", tip, "--")
    commits = ancestry.stdout.splitlines()
    if not ancestry.ok or not commits or commits[0] != tip or not all(map(COMMIT_SHA.fullmatch, commits)):
        return PublicationState.RETRY, "Verify the complete deployment default history"
    if merged not in commits:
        return PublicationState.WITHDRAWN, "the deployment merge is no longer on the default branch"
    paths = DEPLOYMENT_INPUTS
    if merged_pull:
        parent = objects("rev-parse", "--verify", f"{merged}^1")
        if not parent.ok or not COMMIT_SHA.fullmatch(parent.stdout.strip()):
            return PublicationState.RETRY, "Verify the deployment merge's first parent"
        paths = merge_paths(objects, parent.stdout.strip(), merged)
        if paths is None:
            return PublicationState.RETRY, "verify the paths changed by the deployment merge"
    # Compare what actually landed with today's tip. A merge that never matched the tested update is not a revert.
    same = compare_paths(objects, merged, tip, paths)
    if same.returncode == 1:
        return PublicationState.WITHDRAWN, "the default branch no longer has the tested pins, fleet inputs or other deployment changes"
    if not same.ok:
        return PublicationState.RETRY, "verify the tested paths at the deployment default HEAD"
    return PublicationState.RECONCILED, None


def merge_paths(objects, onto, merged):
    changed = objects("diff", "--name-only", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "--no-renames",
                      "-z", onto, merged, "--", binary=True)
    if not changed.ok or (changed.stdout and not changed.stdout.endswith(b"\0")):
        return None
    return tuple(dict.fromkeys((*DEPLOYMENT_INPUTS, *map(os.fsdecode, changed.stdout.split(b"\0")[:-1]))))


def compare_paths(objects, left, right, paths):
    return objects("--literal-pathspecs", "diff", "--quiet", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none",
                   left, right, "--", *paths)


def brief(receipt):
    """A check receipt's bounded record for the step's result."""
    wired = receipt.wire() if isinstance(receipt, CheckReceipt) else dict(receipt)
    if wired.get("tail"):
        wired["tail"] = wired["tail"][-TAIL:]
    return wired


def failed_receipts(receipts):
    """The receipts of checks that ran and did not pass; a check not run (offline) fails nothing."""
    return tuple(receipt for receipt in receipts if receipt.outcome != "notRun"
                 and (receipt.outcome != "exited" or receipt.exit_code != 0))


def failures_for(checkpoint, prepared, remote=()):
    """Remote failures belong to the published SHA; a saved push intent already passed local preparation."""
    if checkpoint.pending is not None and checkpoint.pending.intended == prepared.commit:
        return ()
    if prepared.commit == checkpoint.head and remote:
        return tuple(remote)
    return tuple(map(brief, failed_receipts(prepared.receipts)))


def forge_checks(checks):
    """(failed, state) for a head's forge checks (Forge.checks): the checks that failed, and "pending" while any
    runs, "cancelled" when one ended without a verdict (cancelled or stale: not a failure, so never repaired), "none"
    when the forge reports no checks, or "passed"."""
    failed, states = [], set()
    for run in checks["runs"]:
        if run["status"] != "completed":
            states.add("pending")
        elif run["conclusion"] in FAILURES:
            failed.append({"name": run["name"], "conclusion": run["conclusion"]})
        elif run["conclusion"] not in PASSED:
            states.add("cancelled")
    for status in checks["statuses"]:
        if status["state"] in ("failure", "error"):
            failed.append({"name": status["context"], "conclusion": status["state"]})
        elif status["state"] != "success":
            states.add("pending")
    state = next((name for name in ("pending", "cancelled") if name in states), None)
    return failed, state or ("passed" if checks["runs"] or checks["statuses"] else "none")


def read_default(objects, ref):
    fetched = objects("rev-parse", "--verify", f"{ref}^{{commit}}")
    sha = fetched.stdout.strip() if fetched.ok else None
    return objects, sha if isinstance(sha, str) and COMMIT_SHA.fullmatch(sha) else None
