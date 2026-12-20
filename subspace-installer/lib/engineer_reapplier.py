"""The Engineer's own installer reapply, from its launch to its unloading: the one owner of its transient unit, in
which engineer_reapply.py runs, of that unit's name and of the run's receipt. It says whether the pending reapply holds
the pass or is to be settled, and with which Repair (poll); engineer.py carries the settlement out and decides what it
means."""

from collections import namedtuple

from engineer_model import ERRORS, INCOMPLETE, REAPPLY, WAITING, Action, Repair, RepairStatus, UnitState

# A reapply unit not seen this long after its run began was never taken: longer than systemd-run's own timeout (30)
# and D-Bus's (25).
LAUNCH_GRACE = 60
# How a reapply ended when its unit is gone: never shown by systemd and no receipt, so nothing ran; or a receipt
# without an exit status, so the installer ran and was interrupted, as by a reboot.
NEVER_SHOWN = Repair(RepairStatus.UNCONFIRMED, "systemd never showed the unit")
INTERRUPTED = Repair(RepairStatus.FAILED, "installer reapply was interrupted")
# The pending reapply holds the pass while it runs, or is to be settled with this Repair.
Hold = namedtuple("Hold", "run")
Settle = namedtuple("Settle", "run repair")


def unit(run):
    """A run's reapply unit, named for its ID and start, so no leftover from an earlier journal shares the name."""
    return f"{REAPPLY}-{run.id}-{run.started}.service"


def exited(code):
    """The Repair a reapply that exited with code made, as its receipt records it."""
    if code == 0:
        return Repair(RepairStatus.APPLIED)
    return Repair(RepairStatus.FAILED, ERRORS.get(code, INCOMPLETE) if isinstance(code, int) else INCOMPLETE)


class Reapplier:
    def __init__(self, fleet, journal):
        self.fleet, self.journal = fleet, journal

    def launch(self, fault, units):
        """Record the run and its units, then queue its unit, named from the run as stored, and return the run: the
        pass is held while it runs."""
        run = self.journal.begin(fault, units)
        self.fleet.launch_reapply(unit(run))
        return run

    def poll(self):
        """None with no reapply pending; Hold while its unit is queued, running or unreadable, or not yet shown within
        LAUNCH_GRACE of its start; else Settle with its unit's Repair. A unit gone after that is settled from its
        receipt: its exit status, INTERRUPTED if it has none, or NEVER_SHOWN with no receipt at all."""
        run = self.journal.pending(Action.REAPPLY)
        if run is None:
            return None
        state = self.fleet.reapply_state(unit(run))
        if state.state is UnitState.FINISHED:
            return Settle(run, state.repair)
        if state.state in WAITING or self.journal.now() - run.started < LAUNCH_GRACE:
            return Hold(run)
        receipt = self.fleet.reapply_receipt(unit(run))
        if receipt is None:
            return Settle(run, NEVER_SHOWN)
        return Settle(run, exited(receipt["exit"]) if "exit" in receipt else INTERRUPTED)

    def release(self, run):
        """Unload run's finished unit, whose result was kept only until the run was settled."""
        self.fleet.release(unit(run))

    def sweep(self):
        """Unload any finished reapply unit but the pending run's, by its full name and so its start too: one left
        loaded after its run settled, as after a crash, or from an earlier journal."""
        pending = self.journal.pending(Action.REAPPLY)
        keep = pending and unit(pending)
        for name in self.fleet.loaded_reapplies():
            if name != keep and self.fleet.reapply_state(name).state is UnitState.FINISHED:
                self.fleet.release(name)
