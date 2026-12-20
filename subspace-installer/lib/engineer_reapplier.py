"""The Engineer's own installer reapply, the one owner of its transient unit (name, launch, state) and receipt: it
says whether the pending reapply holds the pass or is to be settled, with which Repair (poll), and engineer.py
carries the settlement out. The Fleet gives it only generic primitives: show, list_units, read and root."""

from collections import namedtuple
import json

from engineer_journal import REAPPLY_SHOWN
from engineer_model import APP, BUSY, BUSY_REASON, ERRORS, REAPPLY, SYSTEMCTL, Action, Repair, RepairStatus
from systemd_show import main_exit

# A reapply unit not seen this long after its run began was never taken: longer than systemd-run's own timeout (30)
# and D-Bus's (25).
LAUNCH_GRACE = 60
INCOMPLETE_RUN = "installer reapply did not complete"
INCOMPLETE = Repair(RepairStatus.FAILED, INCOMPLETE_RUN, may_have_changed=True)
# The receipt is the one rule for whether the installer ran: the helper writes it just before install.sh starts. With
# none, nothing changed: a unit gone after LAUNCH_GRACE was never shown or was lost (UNCONFIRMED), and one that ended
# stopped before the installer ran. With a receipt but no exit status, the installer ran and was interrupted, as by a
# reboot.
NEVER_SHOWN = Repair(RepairStatus.UNCONFIRMED, "systemd never showed the unit")
LOST = Repair(RepairStatus.UNCONFIRMED, "systemd showed the unit, which then went before the installer started")
NOT_STARTED = Repair(RepairStatus.FAILED, "stopped before the installer ran")
INTERRUPTED = Repair(RepairStatus.FAILED, "installer reapply was interrupted", may_have_changed=True)
# The pending reapply holds the pass while it runs, or is to be settled with this Repair.
Hold = namedtuple("Hold", "run reason", defaults=(None,))
Settle = namedtuple("Settle", "run repair")
# A reapply unit queued or running; or one systemctl could not show (UNREADABLE): either may still run. One ENDED
# without a normal exit of its helper, as when it was killed while cleaning up: its receipt may still say how
# install.sh ended.
WAITING, UNREADABLE, ENDED = "waiting", "unreadable", "ended"
MISSING, STARTED = "missing", "started"
RECEIPT_UNREADABLE = "installer reapply receipt unreadable"


def unit(run):
    """A run's reapply unit, named for its ID and start, so no leftover from an earlier journal shares the name."""
    return f"{REAPPLY}-{run.id}-{run.started}.service"


def receipt_path(state_dir, name):
    """Where engineer_reapply_unit.py keeps the receipt of the reapply unit name: root's directory beside the state."""
    return state_dir / "reapply" / f"{name}.json"


def launch_argv(name, tree, fleet_config, state_dir):
    """systemd-run's command for the reapply unit name: a oneshot with no start deadline, so a slow installer is
    never stopped mid-write, which RemainAfterExit keeps loaded with its result, logging to the fleet's root-only
    journal namespace, never a report. It runs engineer_reapply_unit.py on tree with the installed inputs."""
    service = ("/usr/bin/python3", "-B", APP / "lib/engineer_reapply_unit.py", tree, fleet_config,
               receipt_path(state_dir, name))
    # systemd expands ExecStart arguments even on versions without --expand-environment.
    literal = tuple(str(arg).replace("$", "$$").replace("%", "%%") for arg in service)
    return ("/usr/bin/systemd-run", "--quiet", "--no-block", "--unit=" + name, "--service-type=oneshot",
            "--property=RemainAfterExit=yes", "--property=LogNamespace=subspace-fleet",
            "--property=StandardOutput=journal", "--property=StandardError=journal", *literal)


def exited(code):
    """The Repair reported by the helper's unit exit code: BUSY for 75."""
    if code == 0:
        return Repair(RepairStatus.APPLIED)
    if code == BUSY:
        return Repair(RepairStatus.BUSY, BUSY_REASON)
    # The helper reserves ERRORS for refusals before it runs install.sh. Otherwise, even a nonzero exit can have
    # started services, and an abnormal exit without a completed receipt cannot prove the installer did not run.
    refusal = ERRORS.get(code)
    return Repair(RepairStatus.FAILED, refusal) if refusal else INCOMPLETE


def unit_state(props, ok):
    """What systemctl show's props, ok if it answered, say of a reapply unit: None if it is not loaded, WAITING,
    UNREADABLE, ENDED, or the Repair it made once finished. Only the terminal states of a RemainAfterExit oneshot are
    read for the helper's own status, each with a normal exit (ExecMainCode 1, CLD_EXITED): active/exited with
    success and status 0, or failed with an exit-code result and a nonzero status. Anything else, such as a signal, a
    failure to start or samples that disagree, is ENDED, which the receipt then settles."""
    state = props.get("ActiveState")
    job = props.get("Job", "0") not in {"", "0"}
    if props.get("LoadState") == "not-found" and not job:
        return None  # Said outright, even if systemctl also exits non-zero for it.
    if not ok or state is None:
        return UNREADABLE
    if job or state in {"activating", "deactivating", "reloading"}:
        return WAITING
    if state == "inactive" and props.get("ExecMainCode") in {None, "0"}:
        return None
    result, status = props.get("Result"), main_exit(props)
    if state == "active" and props.get("SubState") == "exited" and result == "success" and status == 0:
        return exited(0)
    if state == "failed" and result == "exit-code" and status:
        return exited(status)
    return ENDED


def decode_receipt(data):
    """The Repair a completed receipt records, STARTED without an exit, or RECEIPT_UNREADABLE for invalid data.
    This is install.sh's own status, not the helper's: 0 is APPLIED, anything else FAILED, even a reserved code."""
    try:
        receipt = json.loads(data)
    except (ValueError, RecursionError):
        return RECEIPT_UNREADABLE
    if not isinstance(receipt, dict) or receipt.get("started") is not True:
        return RECEIPT_UNREADABLE
    if "exit" not in receipt:
        return STARTED
    code = receipt["exit"]
    if type(code) is not int:
        return RECEIPT_UNREADABLE
    return Repair(RepairStatus.APPLIED) if code == 0 else INCOMPLETE


def refused(repair):
    """Whether a unit's own Repair says its helper stopped before install.sh: BUSY or a refusal, which explain a
    missing receipt."""
    return repair.status is RepairStatus.BUSY or repair.status is RepairStatus.FAILED and not repair.may_have_changed


class Reapplier:
    def __init__(self, fleet, journal, tree, fleet_config, state_dir):
        self.fleet, self.journal = fleet, journal
        self.tree, self.fleet_config, self.state_dir = tree, fleet_config, state_dir

    def state(self, name):
        return unit_state(*self.fleet.show(name, "LoadState,ActiveState,SubState,Job,Result,ExecMainCode,"
                                                 "ExecMainStatus"))

    def launch(self, fault, units):
        """Record the run and its units, then queue its unit, named from the run as stored, and return the run: the
        pass is held while it runs. Whether systemd took it is read from the unit, not this call, which can time out
        after the job was queued."""
        run = self.journal.begin(fault, units)
        self.fleet.root(*launch_argv(unit(run), self.tree, self.fleet_config, self.state_dir), timeout=30)
        return run

    def receipt(self, name):
        """The completed Repair, a recorded STARTED, MISSING, or RECEIPT_UNREADABLE."""
        try:
            data = self.fleet.read(receipt_path(self.state_dir, name))
        except FileNotFoundError:
            return MISSING
        except OSError:
            return RECEIPT_UNREADABLE
        return decode_receipt(data)

    def poll(self):
        """None with no reapply pending; Hold while its unit waits or cannot be shown, or is not yet shown within
        LAUNCH_GRACE of its start; else Settle. Once systemd shows the unit no longer running, the receipt decides,
        whatever the unit's exit (zero, busy or a refusal), and an unreadable one leaves the run pending for another
        pass. A completed receipt settles it. The unit's exit only interprets a missing or start-only receipt: with
        none, a BUSY or refusing helper stopped before install.sh (its own Repair), any other finished unit stopped
        before the installer ran (NOT_STARTED), and one gone is LOST if systemd showed it before (recorded against the
        run), else NEVER_SHOWN. With a recorded start, a normal zero exit proves success; otherwise the run is
        INCOMPLETE for a unit that finished or INTERRUPTED for one gone."""
        run = self.journal.pending(Action.REAPPLY)
        if run is None:
            return None
        name = unit(run)
        state = self.state(name)
        shown = state in (WAITING, ENDED) or isinstance(state, Repair)  # What systemctl showed, never its silence.
        if shown and self.journal.status(REAPPLY_SHOWN) != name:
            self.journal.set_status(REAPPLY_SHOWN, name)
        if state in (WAITING, UNREADABLE) or state is None and self.journal.now() - run.started < LAUNCH_GRACE:
            return Hold(run)
        found = self.receipt(name)
        if found == RECEIPT_UNREADABLE:
            return Hold(run, RECEIPT_UNREADABLE)
        if found == MISSING:
            if state is None:
                return Settle(run, LOST if self.journal.status(REAPPLY_SHOWN) == name else NEVER_SHOWN)
            return Settle(run, state if isinstance(state, Repair) and refused(state) else NOT_STARTED)
        if found != STARTED:
            return Settle(run, found)
        if isinstance(state, Repair) and state.status is RepairStatus.APPLIED:
            return Settle(run, state)
        return Settle(run, INTERRUPTED if state is None else INCOMPLETE)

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
            state = None if name == keep else self.state(name)
            if state is ENDED or isinstance(state, Repair):
                self.release(name)
