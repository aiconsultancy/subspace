"""The rollout coordinator's deploy port over stream A's deploy record (engineer_deploys, SUB-DOC-10 rev 3 §5).
No service loads it yet.

    deploys = DeployRecord(config, check_now=..., check_result=..., snapshot=...)
    deploys.submit(db, plan, target_digest, components=None, rollout=None, retry=False, now=False)
                                                  (id, key, reused), from engineer_deploys.submit with config
    deploys.get(db, key=None, id=None)            a deploy run by key (its RUN_FIELDS, from engineer_deploys.get),
                                                  or a check run by id; None if there is none

submit passes the Engineer settings it was given (engineer_deploys reads them from the installed file when they are
None), and turns engineer_deploys.DeployRefused, such as while another deploy on this VM is applying or for a release
held after repeated failures, into the coordinator's Refused: the coordinator leaves the target pending and submits
again on a later tick. Stream A's check-now and snapshot are not on main yet, so they are injected, with no default:
check_now(db) -> (run id, result id), check_result(db, id) -> the check run (its state and §3 verification) for an id
check_now returned, and snapshot(db) -> the §4 object. The coordinator names deploy runs by key and check runs by id,
so get(id=...) always reads a check run. When A provides them, they become
engineer_deploys.check_now, its check-run reader and snapshot. Standard library only.
"""

import time

import engineer_deploys
from engineer_rollout_coordinator import RUN_FIELDS, Refused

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

    def submit(self, db, plan, target_digest, components=None, rollout=None, retry=False, now=False):
        try:
            return engineer_deploys.submit(db, plan, target_digest, components, rollout, retry, now,
                                           config=self.config, clock=self.clock)
        except engineer_deploys.DeployRefused as error:
            raise Refused(str(error)) from None

    def get(self, db, key=None, id=None):
        if key is None:
            return None if id is None else self._check_result(db, id)
        record = engineer_deploys.get(db, key=key)
        return None if record is None else {field: record.get(field) for field in RUN_FIELDS}

    def check_now(self, db):
        return self._check_now(db)

    def snapshot(self, db):
        return self._snapshot(db)
