"""Post-deploy and check-now verification (SUB-DOC-10 §3).

The executor supplies a fresh inventory and endpoint scan for this attempt. A TCP connection and
an authenticated API request cannot prove sign-in or an officer reply. Those require separate probes.
An unavailable probe yields unknown, which stops propagation without asserting a rollback-worthy fault.
The caller supplies trusted callbacks returning tri-state verdicts, never command output.
"""

import json
import re
import subprocess
import time

from engineer_config import COMPONENT_NAME
from engineer_declare import Presence
from engineer_inventory import InventorySnapshot, redact
from engineer_model import API_CHECK, GATEWAY_CHECK
from git_source import remote_key

OBSERVED = 140  # bytes of a check's observed text (engineer_report)
RESULT_LIMIT = 4096  # bytes of a stored result
MIGRATIONS_PENDING = 3  # migrate.ts --check's exit when the database lacks migrations (vm/fleet_setup.py)
MIGRATION_TIMEOUT = 60  # seconds
API_PROJECT = "subspace-api"  # the API's Docker Compose project (vm/fleet_setup.py)
COMMIT = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
HOST = re.compile(r"\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?::[0-9]+)?|\b\S+://\S+|\b(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}\b")


def observed(text):
    """text for a check's observed field: no URL or host name, one line, at most OBSERVED bytes. Clipping can leave
    trailing space or a fragment that reads as a host, so it is applied until nothing changes: observed() of its own
    output is that output, which a consumer can check."""
    text = " ".join(str(text).split())
    for _ in range(4):
        clipped = " ".join(HOST.sub("<redacted>", redact(text)).encode()[:OBSERVED].decode(errors="ignore").split())
        if clipped == text:
            return text
        text = clipped
    return "<redacted>"


def check(name, ok, text, at):
    return {"name": name, "ok": ok if isinstance(ok, bool) else None, "observed": observed(text), "at": at}


def payload_revision(snapshot):
    """Use only the inventory's clean installation proof for a process-free Subspace payload.

    A JSON report, including deployedSource, cannot substitute for the private snapshot.
    The live revision of the gateway still comes exclusively from process observations.
    """
    local = snapshot.components.get("subspace")
    if not local or not local.installed or not local.observed_installation:
        return None
    pin, seen = local.installed, local.observed_installation
    source = local.report.get("deployedSource")
    if (local.report.get("status") != "match" or local.report.get("runningRevision") is not None
            or not isinstance(source, dict) or source.get("state") is not Presence.READ
            or source.get("localChanges") is not False or source.get("commit") != seen.commit
            or not seen.repository or seen.repository != remote_key(pin.repo)
            or seen.commit != pin.commit or not isinstance(seen.commit, str) or not COMMIT.fullmatch(seen.commit)):
        return None
    return seen.commit


def revisions(inventory, target, at):
    """Compare every surveyed component and every requested commit, including absent targets."""
    snapshot = inventory if type(inventory) is InventorySnapshot else None
    if snapshot is not None:
        inventory = snapshot.report
    reports = inventory.get("components") if isinstance(inventory, dict) else None
    if (not isinstance(reports, dict) or not reports or inventory.get("deploymentRepositoryFetch")
            or any(not isinstance(name, str) or not COMPONENT_NAME.fullmatch(name) or not isinstance(report, dict)
                   for name, report in reports.items())):
        return check("revisions", None, "incomplete survey inventory", at), {}
    running = {name: commit for name, report in reports.items()
               if isinstance(record := report.get("runningRevision"), dict)
               and isinstance(commit := record.get("commit"), str) and COMMIT.fullmatch(commit)}
    if snapshot is not None and "subspace" in reports and reports["subspace"].get("runningRevision") is None:
        if commit := payload_revision(snapshot):
            running["subspace"] = commit
    if target is not None and (not isinstance(target, dict) or not target or any(
            not isinstance(name, str) or not COMPONENT_NAME.fullmatch(name)
            or not isinstance(commit, str) or not COMMIT.fullmatch(commit) for name, commit in target.items())):
        return check("revisions", None, "invalid target", at), running
    wanted = {**dict.fromkeys(reports), **(target or {})}
    drift = sorted(name for name, commit in wanted.items()
                   if name in reports and reports[name].get("status") == "drift"
                   or commit is not None and name in running and running[name] != commit)
    unknown = sorted(name for name, commit in wanted.items() if name not in drift and (
        name not in reports or reports[name].get("status") != "match" or name not in running))
    if drift:
        return check("revisions", False, "differs: " + ", ".join(drift), at), running
    if unknown:
        return check("revisions", None, "unknown: " + ", ".join(unknown), at), running
    return check("revisions", True, f"{len(wanted)} components match", at), running


def api_migrations(root):
    """migrations() for verify: the running API container's migrate.ts --check, as root."""
    def migrations():
        found = root("/usr/bin/docker", "ps", "--quiet", "--filter", f"label=com.docker.compose.project={API_PROJECT}",
                     "--filter", "label=com.docker.compose.service=api", timeout=8, capture=True)
        container = (found.stdout or "").split() if found.returncode == 0 and isinstance(found.stdout, str) else []
        if len(container) != 1:
            return None, "the API container could not be reached"
        result = root("/usr/bin/docker", "exec", container[0], "bun", "scripts/migrate.ts", "--check",
                      timeout=MIGRATION_TIMEOUT)
        if result.returncode == 0:
            return True, "every migration the API needs is applied"
        if result.returncode == MIGRATIONS_PENDING:
            return False, "migrations are pending"
        return None, f"the migration check could not run (exit {result.returncode})"
    return migrations


def site(receipt, at):
    ok = None if receipt.outcome in ("notRun", "launchFailed") else receipt.outcome == "exited" and receipt.exit_code == 0
    if receipt.outcome == "failed":
        # Only a failed run has a unit result; a receipt without one (an older or fake runner's) still fails.
        detail = f"failed ({getattr(receipt, 'unit_result', None) or 'unknown result'})"
    else:
        detail = {"notRun": "not run", "timedOut": "timed out", "launchFailed": "could not start"}.get(
            receipt.outcome, f"exit {receipt.exit_code}")
    return check(f"site:{receipt.name}", ok, detail, at)


def run_probe(callback, fallback=None):
    try:
        return callback() if callback is not None else fallback
    except (OSError, ValueError, subprocess.SubprocessError):
        return fallback


def verify(target=None, *, scan, inventory, migrations=None, sites=None, signin=None, round_trip=None, clock=time.time):
    """The §3 result (the module docstring). scan is a fresh engineer.Fleet scan, or None if it failed."""
    at = int(clock())
    checks = []
    revision, running = revisions(inventory, target, at)
    checks.append(revision)
    ok, text = run_probe(migrations, (None, "no migration check"))
    checks.append(check("migrations", ok, text, at))
    for name, probe in (("api", API_CHECK), ("stargate", GATEWAY_CHECK)):
        result = None if scan is None else scan.endpoints.get(probe)
        checks.append(check(name, result, probe, at))
    for name, callback in (("irc-signin", signin), ("officer-round-trip", round_trip)):
        verdict = run_probe(callback)
        checks.append(check(name, verdict, "probe unavailable" if verdict is None else "probe completed", at))
    receipts = run_probe(lambda: list(sites())) if sites else None
    if receipts is None:
        checks.append(check("site:*", None, "no post-deploy check runner", at))
    else:
        checks.extend(site(receipt, at) for receipt in receipts)
    oks = [entry["ok"] for entry in checks]
    healthy = False if False in oks else True if all(oks) else None
    result = {"at": at, "healthy": healthy, "revisions": running, "checks": checks}
    if len(json.dumps(result).encode()) > RESULT_LIMIT:
        # Keep negative evidence ahead of successful checks. Never omit revisions and still report success.
        checks.sort(key=lambda entry: (entry["ok"] is True, entry["ok"] is None))
        result["truncated"] = True
        if healthy is True:
            result["healthy"] = None
        if len(json.dumps({**result, "checks": checks[:1]}).encode()) > RESULT_LIMIT:
            result["revisions"] = {}
        while checks and len(json.dumps(result).encode()) > RESULT_LIMIT:
            checks.pop()
    return result
