"""The Engineer's own installer reapply, the one owner of its transient unit (name, launch, state) and receipt: it
says whether the pending reapply holds the pass or is to be settled, with which Repair (poll), and engineer.py
carries the settlement out. The Fleet gives it only generic primitives: show, list_units, read and root."""

from collections import namedtuple
import json

from engineer_journal import REAPPLY_SHOWN
from engineer_model import (APP, BUSY, BUSY_REASON, ERRORS, INCOMPLETE, REAPPLY, SYSTEMCTL, Action, Repair,
                            RepairStatus)

# A reapply unit not seen this long after its run began was never taken: longer than systemd-run's own timeout (30)
# and D-Bus's (25).
LAUNCH_GRACE = 60
# How a reapply ended when its unit is gone after LAUNCH_GRACE: with no receipt, nothing ran, whether systemd never
# showed the unit or lost it after showing it; with a receipt but no exit status, the installer ran and was
# interrupted, as by a reboot.
NEVER_SHOWN = Repair(RepairStatus.UNCONFIRMED, "systemd never showed the unit")
LOST = Repair(RepairStatus.UNCONFIRMED, "systemd showed the unit, which then went before the installer started")
INTERRUPTED = Repair(RepairStatus.FAILED, "installer reapply was interrupted")
# The pending reapply holds the pass while it runs, or is to be settled with this Repair.
Hold = namedtuple("Hold", "run")
Settle = namedtuple("Settle", "run repair")
# A reapply unit queued or running; or one systemctl could not show (UNREADABLE): either may still run.
WAITING, UNREADABLE = "waiting", "unreadable"


def unit(run):
    """A run's reapply unit, named for its ID and start, so no leftover from an earlier journal shares the name."""
    return f"{REAPPLY}-{run.id}-{run.started}.service"


def receipt_path(state_dir, name):
    """Where engineer_reapply.py keeps the receipt of the reapply unit name: root's directory beside the state."""
    return state_dir / "reapply" / f"{name}.json"


def launch_argv(name, tree, fleet_config, state_dir):
    """systemd-run's command for the reapply unit name: a oneshot with no start deadline, so a slow installer is
    never stopped mid-write, which RemainAfterExit keeps loaded with its result, logging to the fleet's root-only
    journal namespace, never a report. It runs engineer_reapply.py on tree with the installed inputs."""
    return ("/usr/bin/systemd-run", "--quiet", "--no-block", "--unit=" + name, "--service-type=oneshot",
            "--property=RemainAfterExit=yes", "--property=LogNamespace=subspace-fleet",
            "--property=StandardOutput=journal", "--property=StandardError=journal", "/usr/bin/python3", "-B",
            APP / "lib/engineer_reapply.py", tree, fleet_config, receipt_path(state_dir, name))


def exited(code):
    """The Repair a reapply that exited with code made, as its unit or receipt records it: BUSY for 75."""
    if code == 0:
        return Repair(RepairStatus.APPLIED)
    if code == BUSY:
        return Repair(RepairStatus.BUSY, BUSY_REASON)
    return Repair(RepairStatus.FAILED, ERRORS.get(code, INCOMPLETE) if isinstance(code, int) else INCOMPLETE)


def unit_state(props, ok):
    """What systemctl show's props, ok if it answered, say of a reapply unit: None if it is not loaded, WAITING,
    UNREADABLE, or the Repair it made once finished. Result says how it ended: only a normal exit (ExecMainCode 1,
    CLD_EXITED) with an exit-code result is read for the unit's own status, so a signal, a failure to start or a
    mismatch between the two is never taken for one."""
    state, code, status = props.get("ActiveState"), props.get("ExecMainCode"), props.get("ExecMainStatus", "")
    job = props.get("Job", "0") not in {"", "0"}
    if props.get("LoadState") == "not-found" and not job:
        return None  # Said outright, even if systemctl also exits non-zero for it.
    if not ok or state is None:
        return UNREADABLE
    if job or state in {"activating", "deactivating", "reloading"}:
        return WAITING
    if state == "inactive" and code in {None, "0"}:
        return None
    if props.get("Result") == "success":
        return exited(0)
    normal = props.get("Result") == "exit-code" and code == "1" and status.isdecimal()
    return exited(int(status) if normal else None)


def receipt_repair(data):
    """The Repair a receipt's bytes record: its exit status, or INTERRUPTED if it has none or cannot be decoded."""
    try:
        receipt = json.loads(data)
    except ValueError:
        return INTERRUPTED
    return exited(receipt["exit"]) if isinstance(receipt, dict) and "exit" in receipt else INTERRUPTED


class Reapplier:
    def __init__(self, fleet, journal, tree, fleet_config, state_dir):
        self.fleet, self.journal = fleet, journal
        self.tree, self.fleet_config, self.state_dir = tree, fleet_config, state_dir

    def state(self, name):
        return unit_state(*self.fleet.show(name, "LoadState,ActiveState,Job,Result,ExecMainCode,ExecMainStatus"))

    def launch(self, fault, units):
        """Record the run and its units, then queue its unit, named from the run as stored, and return the run: the
        pass is held while it runs. Whether systemd took it is read from the unit, not this call, which can time out
        after the job was queued."""
        run = self.journal.begin(fault, units)
        self.fleet.root(*launch_argv(unit(run), self.tree, self.fleet_config, self.state_dir), timeout=30)
        return run

    def poll(self):
        """None with no reapply pending; Hold while its unit waits, or is not yet shown within LAUNCH_GRACE of its
        start; else Settle with its unit's Repair. A unit gone after that is settled from its receipt, and with none,
        as LOST if systemd showed it before (recorded against the run), else NEVER_SHOWN."""
        run = self.journal.pending(Action.REAPPLY)
        if run is None:
            return None
        name = unit(run)
        state = self.state(name)
        shown = state is WAITING or isinstance(state, Repair)  # Only what systemctl showed, never its silence.
        if shown and self.journal.status(REAPPLY_SHOWN) != name:
            self.journal.set_status(REAPPLY_SHOWN, name)
        if isinstance(state, Repair):
            return Settle(run, state)
        if state in (WAITING, UNREADABLE) or self.journal.now() - run.started < LAUNCH_GRACE:
            return Hold(run)
        try:
            return Settle(run, receipt_repair(self.fleet.read(receipt_path(self.state_dir, name))))
        except FileNotFoundError:
            return Settle(run, LOST if self.journal.status(REAPPLY_SHOWN) == name else NEVER_SHOWN)
        except OSError:
            return Settle(run, INTERRUPTED)

    def release(self, name):
        """Unload the finished reapply unit name, whose result was kept only until its run was settled."""
        for verb in ("stop", "reset-failed"):
            self.fleet.root(SYSTEMCTL, verb, "--", name)

    def sweep(self):
        """Unload any finished reapply unit but the pending run's, by its full name and so its start too: one left
        loaded after its run settled, as after a crash, or from an earlier journal."""
        pending = self.journal.pending(Action.REAPPLY)
        keep = pending and unit(pending)
        for name in self.fleet.list_units(REAPPLY + "-*.service"):
            if name != keep and isinstance(self.state(name), Repair):
                self.release(name)
