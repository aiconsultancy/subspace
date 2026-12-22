"""Connect the rollout coordinator to the deployment journal and status readers.

Check requests have both a journal run id and a check id. The coordinator persists the run id.
Authorisation is checked inside the admission transaction. Refusals leave the target pending.
"""

import time

import engineer_deploy_status as status
import engineer_deploys
from engineer_rollout_coordinator import RUN_FIELDS


def by_run(db, run_id):
    """The check run's state, its verification once A has one, and requested: when A admitted the request, as A
    recorded it. requested is admission time, never when the verified inputs were collected; it is kept for local
    reading only and is not published."""
    row = db.execute("SELECT id FROM deploy_checks WHERE run=?", (run_id,)).fetchone()
    if not row:
        return None
    check = status.check_result(db, row[0])
    return {"state": "queued" if check["verification"] is None else "done", "verification": check["verification"],
            "requested": check["requested"]}


class DeployRecord:
    def __init__(self, config, *, check_now=None, check_result=by_run, snapshot=None, clock=time.time):
        self.config, self.clock = config, clock
        self._check_now = check_now or (lambda db: status.check_now(db, clock=clock))
        self._snapshot = snapshot or (lambda db: status.snapshot(db, config, clock=clock))
        self._check_result = check_result

    def matches_scope(self, fleet, selected, local, hosts):
        """The executor must exclude exactly the same selected components as the receipt."""
        try:
            configured, shared = engineer_deploys.settings(self.config)
        except engineer_deploys.DeployRefused:
            return False
        return (configured == fleet and selected.difference(shared) == local
                and all(shared.get(name) == owner for name, owner in hosts.items()))

    def submit(self, db, plan, target_digest, components=None, rollout=None, retry=False, now=False, *,
               authorised=None):
        try:
            return engineer_deploys.submit(db, plan, target_digest, components, rollout, retry, now,
                                           config=self.config, clock=self.clock,
                                           authorised=authorised)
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
