"""The Chief Engineer's deploy verification (SUB-DOC-10 §3): one result for a target, or for the fleet as it runs.

    verify(target=None, *, scan, state_dir, migrations=None, sites=None, round_trip=None, clock) -> dict
    run_pending(worker)    the model worker's turn: verify a requested check once, and store its result
    api_migrations(root)   the API's migrate.ts --check, through the Engineer's root runner

The result is §3's {at, healthy, revisions, checks: [{name, ok, observed, at}]}. ok is true, false or null (unknown);
healthy is true only when every check is true, false when one is false, else null, which the canary gate counts as
not healthy. observed is at most OBSERVED bytes of text this module composes from fixed words, names, commits and
exit codes, with any URL or host name redacted: never raw output. The stored result is at most RESULT_LIMIT bytes.

Checks:
- revisions: the latest survey's inventory (survey.STORE): each component's status is match and, with a target
  ({component: commit}), its running commit is the target's. Without an inventory it is unknown.
- migrations: the API's scripts/migrate.ts --check (0: every migration this API needs is applied, which covers its
  expected set; 3: some are pending). Unknown when the API container cannot be reached, which includes an Engineer
  without the grant to run docker.
- api, stargate, irc-signin: the repair loop's own probes, from a fresh scan (engineer.Fleet.scan): its "Subspace
  API", "gateway endpoint" and "IRC" checks. irc-signin is the IRC reachability probe, as the repair loop makes it.
- officer-round-trip: for now the repair loop's "officer request" authentication probe, said so in observed. A
  real request and reply (design §2.5, Q5) plugs in as round_trip() -> (ok, observed).
- site:<name>: sites() -> CheckReceipts from engineer_checks.run_check over the deployed checkout's
  .subspace/engineer-checks.json (phase post-deploy). Without a runner, one site:* check is unknown, never failed.
- active-work is the executor's resume check, not part of check-now.
"""

import json
from pathlib import Path
import re
import time

import engineer_deploys as deploys
from engineer_inventory import redact
from engineer_model import API_CHECK, GATEWAY_CHECK, IRC_CHECK, OFFICER_CHECK, LockState
import engineer_survey as survey

OBSERVED = 140  # bytes of a check's observed text (engineer_report)
RESULT_LIMIT = 4096  # bytes of a stored result
MIGRATIONS_PENDING = 3  # migrate.ts --check's exit when the database lacks migrations (vm/fleet_setup.py)
MIGRATION_TIMEOUT = 60  # seconds
API_PROJECT = "subspace-api"  # the API's Docker Compose project (vm/fleet_setup.py)
COMMIT = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
NAME = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
HOST = re.compile(r"\b\S+://\S+|\b(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}\b")
# The §3 name of each check the repair loop's scan makes, with what observed says beside its own name.
PROBED = (("api", API_CHECK, ""), ("stargate", GATEWAY_CHECK, ""), ("irc-signin", IRC_CHECK, "reachability"),
          ("officer-round-trip", OFFICER_CHECK, "authentication probe only, no round trip yet"))


def observed(text):
    """text for a check's observed field: no URL or host name, one line, at most OBSERVED bytes."""
    text = HOST.sub("<redacted>", redact(" ".join(str(text).split())))
    return text.encode()[:OBSERVED].decode(errors="ignore")


def check(name, ok, text, at):
    return {"name": name, "ok": ok, "observed": observed(text), "at": at}


def revisions(state_dir, target, at):
    """(the revisions check, {component: running commit}) from the latest stored inventory."""
    try:
        reports = json.loads((Path(state_dir) / survey.STORE).read_text())["components"]
        reports = {name: report for name, report in reports.items() if NAME.fullmatch(name) and isinstance(report,
                                                                                                         dict)}
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return check("revisions", None, "no survey inventory", at), {}
    running = {name: commit for name, report in reports.items()
               if isinstance(commit := (report.get("runningRevision") or {}).get("commit"), str)
               and COMMIT.fullmatch(commit)}
    wanted = target or {name: None for name in reports}
    drift = sorted(name for name, commit in wanted.items()
                   if name in reports and reports[name].get("status") == "drift"
                   or commit is not None and name in running and running[name] != commit)
    unknown = sorted(name for name, commit in wanted.items() if name not in drift and (
        name not in reports or reports[name].get("status") != "match" or commit is not None and name not in running))
    if drift:
        return check("revisions", False, "differs: " + ", ".join(drift), at), running
    if unknown:
        return check("revisions", None, "unknown: " + ", ".join(unknown), at), running
    return check("revisions", True, f"{len(wanted)} components match", at), running


def api_migrations(root):
    """migrations() for verify: the running API container's migrate.ts --check, as root."""
    def migrations():
        found = root("/usr/bin/docker", "ps", "--quiet", "--filter", f"label=com.docker.compose.project={API_PROJECT}",
                     "--filter", "label=com.docker.compose.service=api", capture=True)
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
    ok = None if receipt.outcome == "notRun" else receipt.outcome == "exited" and receipt.exit_code == 0
    detail = {"notRun": "not run", "timedOut": "timed out", "launchFailed": "could not start"}.get(
        receipt.outcome, f"exit {receipt.exit_code}")
    return check(f"site:{receipt.name}", ok, detail, at)


def verify(target=None, *, scan, state_dir, migrations=None, sites=None, round_trip=None, clock=time.time):
    """The §3 result (the module docstring). scan is a fresh engineer.Fleet scan, or None if it failed."""
    at = int(clock())
    checks = []
    revision, running = revisions(state_dir, target, at)
    checks.append(revision)
    ok, text = migrations() if migrations else (None, "no migration check")
    checks.append(check("migrations", ok, text, at))
    for name, probe, label in PROBED:
        if name == "officer-round-trip" and round_trip is not None:
            checks.append(check(name, *round_trip(), at))
            continue
        result = None if scan is None else scan.endpoints.get(probe)
        why = "the fleet scan failed" if scan is None else scan.unavailable.get(probe, "not probed")
        text = f"{probe}: " + ("passed" if result else "failed" if result is False else f"unknown, {why}")
        checks.append(check(name, result, text + (f" ({label})" if label else ""), at))
    if sites is None:
        checks.append(check("site:*", None, "no post-deploy check runner", at))
    else:
        checks.extend(site(receipt, at) for receipt in sites())
    oks = [entry["ok"] for entry in checks]
    healthy = False if False in oks else True if all(oks) else None
    result = {"at": at, "healthy": healthy, "revisions": running, "checks": checks}
    while len(json.dumps(result).encode()) > RESULT_LIMIT and len(result["checks"]) > len(PROBED) + 2:
        result["checks"].pop()  # Only very many site checks get here: what remains still decides healthy.
    return result


def run_pending(worker, sites=None):
    """The model worker's turn: once a check is requested and the installers and repairs are idle, verify and store
    its result with its runs row and report. A held installer lock or a repair in progress makes it wait."""
    db = worker.journal.db
    pending = db.execute("SELECT id FROM deploy_checks WHERE verification IS NULL ORDER BY id").fetchone() if (
        db.execute("SELECT 1 FROM sqlite_master WHERE name='deploy_checks'").fetchone()) else None
    if pending is None or worker.fleet.installer_lock() is not LockState.FREE or worker.journal.repair_in_progress():
        return None
    result = verify(scan=worker.scan(), state_dir=worker.config.state_dir, sites=sites,
                    migrations=api_migrations(worker.fleet.root), clock=worker.journal.clock)
    with deploys.writing(db, worker.journal.clock) as journal:
        if db.execute("UPDATE deploy_checks SET at=?, verification=? WHERE id=? AND verification IS NULL",
                      (result["at"], json.dumps(result, sort_keys=True), pending[0])).rowcount:
            state = {True: "healthy", False: "unhealthy", None: "unknown"}[result["healthy"]]
            journal.write_observation("deploy check", state, f"check {pending[0]} done: {state}",
                                      lambda run: f"Engineer #{run}: deploy check {pending[0]} done: {state}")
    return result
