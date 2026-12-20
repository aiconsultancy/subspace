"""The Engineer's own installer reapply, from its launch to its unloading: the one owner of its transient unit, in
which engineer_reapply.py runs. engineer.py decides what a settled reapply means (Engineer.settle); this module
decides when it is settled, and holds the pass until then."""

import re

from engineer_model import (FLEET, HELD_LIMIT, LAST_PASS, LEFTOVER, REAPPLY, UNCONFIRMED, WAITING, Action, Fault,
                            Outcome, Repair, Run, Turn, UnitState, reapply_unit)

# A reapply unit not seen this long after its run began was never taken: longer than systemd-run's own timeout (30)
# and D-Bus's (25). After UNCONFIRMED_LIMIT such launches in a row, the Engineer reports it.
LAUNCH_GRACE, UNCONFIRMED_LIMIT = 60, 3
UNIT = re.compile(re.escape(REAPPLY) + r"-([0-9]{1,18})-([0-9]{1,18})\.service")


class Reapplier:
    def __init__(self, engineer):
        self.engineer, self.fleet, self.journal = engineer, engineer.fleet, engineer.journal

    def launch(self, fault, units):
        """Record the run and its units, then queue its unit: the pass is held while it runs."""
        run = Run(self.journal.begin(fault, units), self.journal.now(), fault, units)
        self.fleet.launch_reapply(reapply_unit(run))
        self.wait(run)
        return Turn.HOLD

    def turn(self, lock_free):
        """How the pass goes on, and the scan it goes on with, if this settled the pending reapply. It is held while
        the reapply's unit is queued, running or unreadable, or not yet shown within LAUNCH_GRACE of its start. A
        finished one settles only while no installer holds the lock, and the pass goes on with the scan that
        verified it; an unconfirmed launch settles without an attempt."""
        run = self.journal.pending(Action.REAPPLY)
        if run is None:
            return Turn.CONTINUE if lock_free else Turn.DEFER, None
        state = self.fleet.reapply_state(reapply_unit(run))
        if state in WAITING or state is UnitState.ABSENT and self.journal.now() - run.started < LAUNCH_GRACE:
            self.wait(run)
            return Turn.HOLD, None
        if not lock_free:
            return Turn.DEFER, None
        if state is UnitState.ABSENT:
            self.engineer.unconfirmed(run, (self.journal.status(UNCONFIRMED) or 0) + 1, UNCONFIRMED_LIMIT)
            return Turn.CONTINUE, None
        scan = self.engineer.verified(run.fault, state, run.units)
        self.engineer.settle(run, scan, state, status={UNCONFIRMED: None})
        self.fleet.release(reapply_unit(run))
        return Turn.CONTINUE, scan

    def sweep(self):
        """Unload any finished reapply unit left loaded after its run settled, as after a crash, and record it."""
        for run in (Run(int(match[1]), int(match[2]), None, None)
                    for unit in self.fleet.loaded_reapplies() if (match := UNIT.fullmatch(unit))):
            if self.journal.settled(run.id) and isinstance(self.fleet.reapply_state(reapply_unit(run)), Repair):
                self.fleet.release(reapply_unit(run))
                self.journal.set_status(LEFTOVER, {"run": run.id, "at": self.journal.now()})

    def wait(self, run):
        """A pass the reapply holds: nothing is repaired, reports still go out, and the run is reported once if it is
        still waiting HELD_LIMIT after it began."""
        now = self.journal.now()
        if now - run.started >= HELD_LIMIT:
            alert = Fault(FLEET, f"reapply #{run.id} running for {(now - run.started) // 60} min",
                          "the installer reapply has not finished")
            self.journal.alert_once(f"reapply {run.id}", alert, {"reapplyRun": run.id},
                                    lambda alerted: self.engineer.report(alerted, alert, Outcome.OBSERVED,
                                                                         "not finished"))
        self.journal.set_status(LAST_PASS, {"at": now, "deferred": "installer reapply running", "reapplyRun": run.id})
        self.engineer.flush()
