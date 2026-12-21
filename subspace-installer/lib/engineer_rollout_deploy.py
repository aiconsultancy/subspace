"""The rollout coordinator's deploy port over stream A's deploy record (engineer_deploys, SUB-DOC-10 rev 5 §5).
No service loads it yet.

    deploys = DeployRecord(config, check_now=..., check_result=..., snapshot=...)
    deploys.submit(db, plan, target_digest, components=None, rollout=None, retry=False, now=False, authorised=None)
                                                  (id, key, reused), from engineer_deploys.submit with config; None
                                                  when the turn is revoked or the record refuses the submit for now
    deploys.get(db, key=None, id=None)            a deploy run by key (its RUN_FIELDS, from engineer_deploys.get),
                                                  or a check run by id; None if there is none

submit passes the Engineer settings it was given (engineer_deploys reads them from the installed file when they are
None). authorised, the coordinator's check that its turn still stands, is called inside the deploy record's admission
when engineer_deploys.submit takes it, and immediately before the submit otherwise. A False answer submits nothing
and returns None, as the coordinator's DeployPort says. A refusal, engineer_deploys.DeployRefused (DeployWaiting
included: the record waits for the active deploy, or holds or backs off the release), also returns None: the
coordinator keeps the target pending, publishes no turn for it and submits again on a later tick; it never fails the
target. Stream A's check-now, check-run reader and snapshot are not on main yet, so they are injected, with no
default: check_now(db) -> (run id, result id), check_result(db, id) -> the check run (its state and §3
verification) for an id check_now returned, and snapshot(db) -> the §4 object. The coordinator names deploy runs by
key and check runs by id, so get(id=...) always reads a check run. Standard library only.
"""

import inspect
import time

import engineer_deploys
from engineer_rollout_coordinator import RUN_FIELDS

INJECTED = ("check_now", "check_result", "snapshot")


class DeployRecord:
    def __init__(self, config, *, check_now=None, check_result=None, snapshot=None, clock=time.time):
        given = {"check_now": check_now, "check_result": check_result, "snapshot": snapshot}
        missing = [name for name in INJECTED if not callable(given[name])]
        if missing:
            raise ValueError(f"DeployRecord needs {', '.join(missing)}: stream A's engineer_deploys does not provide "
                             "them yet, so they are injected")
        self.config, self.clock = config, clock
        self._check_now, self._check_result, self._snapshot = check_now, check_result, snapshot

    def submit(self, db, plan, target_digest, components=None, rollout=None, retry=False, now=False, *,
               authorised=None):
        admits = "authorised" in inspect.signature(engineer_deploys.submit).parameters
        if authorised is not None and not admits and not authorised():
            return None  # Until #546 moves this check into engineer_deploys.submit's admission transaction.
        try:
            return engineer_deploys.submit(db, plan, target_digest, components, rollout, retry, now,
                                           config=self.config, clock=self.clock,
                                           **({"authorised": authorised} if admits else {}))
        except engineer_deploys.DeployRefused:
            return None

    def get(self, db, key=None, id=None):
        if key is None:
            return None if id is None else self._check_result(db, id)
        record = engineer_deploys.get(db, key=key, clock=self.clock)
        return None if record is None else {field: record.get(field) for field in RUN_FIELDS}

    def check_now(self, db):
        return self._check_now(db)

    def snapshot(self, db):
        return self._snapshot(db)
