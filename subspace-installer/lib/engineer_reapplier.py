"""The Engineer's own installer reapply, from its launch to its unloading: the one owner of its transient unit, in
which engineer_reapply.py runs. It decides when the pending reapply is settled and with which Repair (poll);
engineer.py carries that out and decides what the settlement means."""

from engineer_model import WAITING, Action, Pending, Repair, RepairStatus, Turn, UnitState, reapply_unit

# A reapply unit not seen this long after its run began was never taken: longer than systemd-run's own timeout (30)
# and D-Bus's (25).
LAUNCH_GRACE = 60
UNCONFIRMED = Repair(RepairStatus.UNCONFIRMED, "systemd never showed the unit")


class Reapplier:
    def __init__(self, fleet, journal):
        self.fleet, self.journal = fleet, journal

    def launch(self, fault, units):
        """Record the run and its units, then queue its unit, named from the run as stored, and return the run: the
        pass is held while it runs."""
        run = self.journal.begin(fault, units)
        self.fleet.launch_reapply(reapply_unit(run.id, run.started))
        return run

    def poll(self, lock_free):
        """The Pending reapply: held (HOLD) while its unit is queued, running or unreadable, or not yet shown within
        LAUNCH_GRACE of its start; deferred while another installer holds the lock; else to be settled (CONTINUE)
        with its unit's Repair, or UNCONFIRMED if systemd never showed it. With none pending, the pass goes on only
        while the lock is free."""
        run = self.journal.pending(Action.REAPPLY)
        if run is None:
            return Pending(Turn.CONTINUE if lock_free else Turn.DEFER)
        unit = self.fleet.reapply_state(reapply_unit(run.id, run.started))
        if unit.state in WAITING or unit.state is UnitState.ABSENT and self.journal.now() - run.started < LAUNCH_GRACE:
            return Pending(Turn.HOLD, run)
        if not lock_free:
            return Pending(Turn.DEFER, run)
        return Pending(Turn.CONTINUE, run, unit.repair if unit.state is UnitState.FINISHED else UNCONFIRMED)

    def sweep(self):
        """Unload any finished reapply unit but the pending run's, by its full name and so its start too: one left
        loaded after its run settled, as after a crash, or from an earlier journal."""
        pending = self.journal.pending(Action.REAPPLY)
        keep = pending and reapply_unit(pending.id, pending.started)
        for unit in self.fleet.loaded_reapplies():
            if unit != keep and self.fleet.reapply_state(unit).state is UnitState.FINISHED:
                self.fleet.release(unit)
