"""Fakes for the rollout tests: stream A's in-process deploy API, the exchange between fleets and the pins pull
request, as plain state."""

import copy
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
from engineer_deploys import DeployRefused  # noqa: E402
from engineer_plans import PlanStore, digest  # noqa: E402
from engineer_rollout_coordinator import SubmitRefused  # noqa: E402
from engineer_rollout_exchange import Read  # noqa: E402

SCOPE = "subspace+stargate"
TARGET = {"subspace": "a" * 40, "stargate": "b" * 40}
PREVIOUS = {"subspace": "0" * 40, "stargate": "1" * 40}


class FakeDeploy:
    """Stream A's in-process API (SUB-DOC-10 rev 3 §2, §5) for one fleet. A derives the deploy scope, fleet without
    components and shared:<sorted names> with them, and keys a deploy sha256(fleet, scope, target digest); it refuses
    components this fleet does not own. A submit of an existing deploy returns its row, and only retry reopens a
    restored or failed one, the same row, with one more attempt, which a back-off can hold in deferred until
    advance(). Each deploy ends with the next scripted outcome: done, restored, failed, running (no end yet) or
    held-decision (held with a decision). check_now is admitted as a check run, which ends after check_delay reads
    with its verification, the §3 result, made at that time.

    Shared admission follows A's derive_scope (engineer_deploys): every named component must be one this fleet owns
    and one the plan selects; otherwise submit raises SubmitRefused, as the real port
    (engineer_rollout_deploy.DeployRecord) does for DeployRefused, before authorised is asked and before anything is
    recorded. refuse = (code, A's text), or a function of components giving one or None, refuses submits so. The plan
    is the journal's own (PlanStore on db) when db is given, else the explicit selected. A fleet deploy sets only its
    target's components; a shared deploy sets each of its components to the plan's selected commit. A fleet's other
    observations, such as a shared component it does not host, are only what the fixture gave it."""

    ENDING = ("done", "restored", "failed", "superseded")

    def __init__(self, fleet, outcomes=(), backoff=False, *, scope=SCOPE, owned=(), target=TARGET, running=None,
                 clock=lambda: 3000, compatible=True, check_delay=0, selected=None):
        self.fleet, self.outcomes, self.backoff, self.scope, self.owned = fleet, list(outcomes), backoff, scope, owned
        self.target, self.running = dict(target), dict(TARGET if running is None else running)
        self.clock, self.compatible, self.check_delay = clock, compatible, check_delay
        self.rows, self.calls, self.held, self.components = {}, [], {}, []
        self.selected, self.refuse = selected, None

    def settled(self, row):
        outcome = self.outcomes.pop(0) if self.outcomes else "done"
        healthy = outcome == "done"
        if healthy and row["scope"] == "fleet":
            self.running.update(self.target)
        if healthy and row["scope"].startswith("shared:"):
            self.running.update(row["deploys"])
        row.update(state="held" if outcome == "held-decision" else outcome,
                   decision={"key": "fixture", "identifier": "D-1"} if outcome == "held-decision" else None,
                   verification={"at": self.clock(), "healthy": healthy, "revisions": dict(self.running),
                                 "checks": [{"name": "api", "ok": healthy}]})

    def matches_scope(self, fleet, selected, local, hosts):
        return fleet == self.fleet  # No separate executor configuration in this fake.

    def submit(self, db, plan, target_digest, components=None, rollout=None, retry=False, now=False, *, authorised=None):
        try:
            deploys = self.admitted(db, plan, components)
        except DeployRefused as refused:  # as the real port: a refusal, never a lost turn
            raise SubmitRefused("refused", str(refused)) from refused
        refusal = self.refuse(components) if callable(self.refuse) else self.refuse
        if refusal is not None:
            raise SubmitRefused(*refusal)
        if authorised is not None and not authorised():
            return None
        self.calls.append(("submit", retry))
        self.components.append(components)
        scope = "shared:" + ",".join(sorted(components)) if components else "fleet"
        key = digest({"fleet": self.fleet, "scope": scope, "target": target_digest})
        row = self.rows.get(key)
        if row is None:
            row = self.rows[key] = {"id": len(self.rows) + 1, "kind": "deploy", "key": key, "scope": scope,
                                    "plan": plan, "rollout": rollout, "attempts": 1, "deploys": deploys}
            self.settled(row)
            return row["id"], key, False
        if retry and row["state"] in ("restored", "failed"):
            row["attempts"] += 1
            if self.backoff:
                row["state"] = "deferred"
            else:
                self.settled(row)
        return row["id"], key, True

    def admitted(self, db, plan, components):
        """{component: selected commit} a shared deploy of components sets; DeployRefused, writing nothing, unless
        each is a shared component this fleet owns and the plan selects (A's derive_scope)."""
        names = sorted(set(components or ()))
        if not names:
            return {}
        selected = self.selected if db is None else PlanStore(db, self.clock).get(plan).selected
        chosen = (selected or {}).get("components") or {}
        for name in names:
            if name not in self.owned:
                raise DeployRefused(f"{name} is deployed by its owner fleet, not this one")
            if name not in chosen:
                raise DeployRefused(f"The plan selects no {name}")
        return {name: chosen[name]["commit"] for name in names}

    def advance(self):
        """The back-off ends, or a running deploy finishes: deferred and running rows settle."""
        for row in self.rows.values():
            if row["state"] in ("deferred", "running"):
                self.settled(row)

    def get(self, db, key=None, id=None, consumer=None):
        row = next((row for row in self.rows.values() if (row["id"] == id if id is not None else row["key"] == key)),
                   None)
        if row is not None and row["kind"] == "check" and row["state"] == "queued":
            if row["reads"] < self.check_delay:
                row["reads"] += 1
            else:
                row.update(state="done", verification={
                    "at": self.clock(), "healthy": self.compatible, "revisions": dict(self.running),
                    "checks": [{"name": "api", "ok": self.compatible}]})
        return copy.deepcopy(row)

    def proof_request(self, db, key, consumer, attempt):
        """No proof is ever handed to the fake: as engineer_rollout_deploy.DeployRecord.proof_request without one."""
        return None

    def receipt_identity(self, db, key):
        """Who the deploy for key is, as engineer_rollout_deploy.DeployRecord.receipt_identity gives it."""
        row = self.rows.get(key)
        if row is None or row["kind"] != "deploy":
            return None
        verification = row.get("verification")
        return {**{field: row.get(field) for field in ("key", "state", "attempts", "plan", "scope")},
                "at": verification.get("at") if isinstance(verification, dict) else None}

    def runs_for_rollout(self, db, rollout):
        return [row for row in self.deploys() if row["rollout"] == rollout]

    def check_now(self, db):
        """Admit a check: (run id, result id). The result is read later, with get(id=run id)."""
        self.calls.append(("check-now", False))
        number = len(self.rows) + 1
        # Until it ends, the run's verification is incomplete; only an ended run's is the §3 result.
        self.rows[f"check-{number}"] = {"id": number, "kind": "check", "key": None, "state": "queued", "reads": 0,
                                        "verification": {"checks": []}}
        return number, f"result-{number}"

    def last_check(self, db):
        """The highest check run admitted so far, or 0: a later check gets a higher one, as A's does."""
        return max((row["id"] for row in self.rows.values() if row["kind"] == "check"), default=0)

    def hold(self, db, key=None, until=None, reason=""):
        self.held[key] = (until, reason)

    def release(self, db, key=None):
        self.held.pop(key, None)

    def snapshot(self, db):
        return {"fleet": self.fleet, "components": {name: {"running": commit} for name, commit in self.running.items()},
                "health": {"at": self.clock(), "ok": True, "failing": []}, "paused": bool(self.held) or None}

    def deploys(self):
        return [row for row in self.rows.values() if row["kind"] == "deploy"]

    def submitted(self):
        return [call for call in self.calls if call[0] == "submit"]


class MemoryExchange:
    """The exchange between fleets in memory: one document per path with an integer version, and a compare-and-swap
    write that refuses a stale version."""

    def __init__(self):
        self.files, self.writes = {}, []

    def read(self, path):
        document, version = self.files.get(path, (None, None))
        return Read(copy.deepcopy(document), version)

    def write(self, path, document, version):
        current = self.files.get(path, (None, None))[1]
        if current != version:
            return False
        self.files[path] = (copy.deepcopy(document), (current or 0) + 1)
        self.writes.append(path)
        return True

    def authorise_turn(self, scope, document):
        return self.read_rollout(scope).document == document and not (self.read_controls(scope).document or {}).get("defer")

    def read_rollout(self, scope):
        return self.read(f"rollouts/{scope}.json")

    def write_rollout(self, scope, document, version):
        return self.write(f"rollouts/{scope}.json", document, version)

    def read_status(self, fleet):
        return self.read(f"fleets/{fleet}.json")

    def write_status(self, fleet, status, version):
        return self.write(f"fleets/{fleet}.json", status, version)

    def read_controls(self, scope):
        return self.read(f"controls/{scope}.json")

    def set_controls(self, scope, controls):
        path = f"controls/{scope}.json"
        return self.write(path, controls, self.files.get(path, (None, None))[1])


class FakePins:
    """The deployment repository's pins pull requests, found by branch before one is opened. Only the test merges or
    closes one, as the repository's own review and merge would."""

    def __init__(self):
        self.pulls, self.state, self.opened = {}, {}, 0

    def open_or_find(self, rollout_key, components, selected, authorised):
        branch = f"engineer/rollout-{rollout_key[:12]}"
        if branch not in self.pulls:
            if not authorised():
                return None
            self.opened += 1
            self.pulls[branch] = {"repository": "example-org/fleet-deployment", "number": self.opened,
                                  "branch": branch}
        return dict(self.pulls[branch])

    def merged(self, pull):
        return self.state.get(pull["number"])

    def deployed(self, pull, component):
        return self.merged(pull)

    def merge(self, number):
        self.state[number] = True

    def close(self, number):
        self.state[number] = False
