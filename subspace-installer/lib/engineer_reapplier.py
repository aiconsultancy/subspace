"""The Engineer's own installer reapply, the one owner of its transient unit (name, launch, state), its receipt and
staging sweep, and the Lease its settlement holds: it says whether the pending reapply holds the pass or is to be settled,
with which Repair (poll), and engineer.py carries the settlement out. The Fleet gives it only generic primitives:
show, read and root."""

from array import array
from collections import namedtuple
from contextlib import contextmanager
import json
import os
import socket
import subprocess
import threading

from engineer_journal import REAPPLY_SHOWN
from engineer_model import (APP, BUSY, BUSY_REASON, ERRORS, LEASE_DESCRIPTORS, LEASE_GRANTED, LEASE_REFUSED, PROPERTIES,
                            REAPPLY, REAPPLY_UNIT, SUDO, Action, LockState, Repair, RepairStatus,
                            receipt_path)
from systemd_show import main_exit, queued_job

# An absent reapply without a receipt can still appear during this grace: longer than systemd-run's own timeout (30)
# and D-Bus's (25).
LAUNCH_GRACE = 60
INCOMPLETE_RUN = "installer reapply did not complete"
INCOMPLETE = Repair(RepairStatus.FAILED, INCOMPLETE_RUN, may_have_changed=True)
# The receipt is the one rule for whether the installer ran: the helper writes it just before install.sh starts. With
# none, nothing changed: a unit gone after LAUNCH_GRACE was never shown or was lost (UNCONFIRMED), and one that ended
# stopped before the installer ran. A start-only receipt is conservative: absent proof otherwise, the installer may
# have started and been interrupted, as by a reboot.
NEVER_SHOWN = Repair(RepairStatus.UNCONFIRMED, "systemd never showed the unit")
LOST = Repair(RepairStatus.UNCONFIRMED, "systemd showed the unit, which then went before the installer started")
NOT_STARTED = Repair(RepairStatus.FAILED, "stopped before the installer ran")
SPAWN_FAILED = Repair(RepairStatus.FAILED, "installer did not start")
INTERRUPTED = Repair(RepairStatus.FAILED, "installer reapply was interrupted", may_have_changed=True)
# The pending reapply holds the pass while it runs, with why if it is not simply running, how long it has run on the
# boot it launched from (elapsed seconds, None from another boot or without a launch clock; Reapplier.held) and
# whether a settlement's lease found both installer locks free before it held (freed); or it is to be settled with
# this Repair.
Hold = namedtuple("Hold", "run reason elapsed freed", defaults=(None, None, False))
Settle = namedtuple("Settle", "run repair")
# A reapply unit queued or running; or one systemctl could not show (UNREADABLE): either may still run. One ENDED
# without a normal exit of its helper, as when it was killed while cleaning up: its receipt may still say how
# install.sh ended.
WAITING, UNREADABLE, ENDED = "waiting", "unreadable", "ended"
MISSING, RECEIPT_STARTED = "missing", "started"
RECEIPT_UNREADABLE = "installer reapply receipt unreadable"


def unit(run):
    """A run's reapply unit, named for its ID and start, so no leftover from an earlier journal shares the name."""
    return f"{REAPPLY}-{run.id}-{run.started}.service"


def launch_argv(name):
    """systemd-run's command for the reapply unit name: a oneshot with no start deadline, so a slow installer is
    never stopped mid-write, which RemainAfterExit keeps loaded with its result, logging to the fleet's root-only
    journal namespace, never a report. The helper loads installed paths itself under the locks."""
    if not REAPPLY_UNIT.fullmatch(name):
        raise ValueError("Invalid reapply unit name.")
    return ("/usr/bin/systemd-run", "--quiet", "--no-block", "--unit=" + name, "--service-type=oneshot",
            "--property=RemainAfterExit=yes", "--property=LogNamespace=subspace-fleet",
            "--property=StandardOutput=journal", "--property=StandardError=journal", "/usr/bin/python3", "-B",
            APP / "lib/engineer_reapply_unit.py", name)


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
    job = queued_job(props)
    if props.get("LoadState") == "not-found" and not job:
        return None  # Said outright, even if systemctl also exits non-zero for it.
    if not ok or state is None:
        return UNREADABLE
    if job or state in {"activating", "deactivating", "reloading"}:
        return WAITING
    result, status = props.get("Result"), main_exit(props)
    if state == "active" and props.get("SubState") == "exited" and result == "success" and status == 0:
        return exited(0)
    if state == "failed" and result == "exit-code" and status:
        return exited(status)
    return ENDED


def decode_receipt(data):
    """The Repair a completed receipt records, RECEIPT_STARTED for a start-only record, or RECEIPT_UNREADABLE.
    A recorded refusal to spawn means no installer ran. Otherwise the exit is install.sh's, not the helper's:
    0 is APPLIED, anything else FAILED, even a reserved code."""
    try:
        receipt = json.loads(data.decode("utf-8"))
    except (ValueError, RecursionError):
        return RECEIPT_UNREADABLE
    if isinstance(receipt, dict) and receipt.get("started") is False and receipt.keys() == {"started"}:
        return SPAWN_FAILED
    if not isinstance(receipt, dict) or receipt.get("started") is not True:
        return RECEIPT_UNREADABLE
    if "exit" not in receipt:
        return RECEIPT_STARTED
    code = receipt["exit"]
    if type(code) is not int:
        return RECEIPT_UNREADABLE
    return Repair(RepairStatus.APPLIED) if code == 0 else INCOMPLETE


def refused(repair):
    """Whether a unit's own Repair says its helper stopped before install.sh: BUSY or a refusal, which explain a
    missing receipt."""
    return repair.status is RepairStatus.BUSY or repair.status is RepairStatus.FAILED and not repair.may_have_changed


HELPER = APP / "lib/engineer_reapply_unit.py"
# Bound the root descriptor broker's handshake and cleanup, not the settlement using the transferred locks.
LEASE_TIMEOUT = 10
# Why a lease was not taken when no installer was seen holding a lock (Lease.why), as status shows it.
LEASE_UNAVAILABLE = "installer lock lease unavailable"


class LeaseBusy(RuntimeError):
    """A second acquisition of one Lease, which is single-use: refused, leaving its own grant untouched."""


def close_all(descriptors):
    """Close every descriptor, even if one fails (the first failure is raised once all are closed)."""
    failed = None
    for descriptor in descriptors:
        try:
            os.close(descriptor)
        except OSError as error:
            failed = failed or error
    if failed:
        raise failed


class Pin:
    """One pinned block (Lease.pinned): its thread, and whether its section was admitted."""

    __slots__ = ("thread", "admitted")

    def __init__(self, thread):
        self.thread, self.admitted = thread, False


class Lease:
    """Own both locked file descriptions through the commit. The root broker (engineer_reapply_unit.py --lease)
    transfers them and can exit. lock is FREE once both arrived, HELD when the broker found an installer holding one,
    else UNKNOWN, with why. lock keeps its answer after the block; holding the locks is descriptors, which the block's
    end closes and empties.

    A Lease is single-use: one acquisition attempt, refused or failed included, then one release. Entering it again,
    nested or after its block, or after an exit, raises LeaseBusy and changes nothing; a new acquisition is a new
    Lease. So its grant, its answer (lock, why, released) and its cleanup are always its own attempt's. Its state
    changes under its lifecycle condition:
    - acquire receives the descriptors privately and publishes them, with acquisition (a new object, None before and
      once released), only if no exit came first; whatever it does not publish it closes. An exit during the
      acquire leaves it UNKNOWN.
    - claim(acquisition) gives the grant to one holder, once, while it is current with no exit asked for.
    - pinned(acquisition) keeps the descriptors open for a block. An exit asked for meanwhile ends the grant at once
      (no new claim, pin or admission) but closes the descriptors only when the last pin ends: from another thread
      the exit waits for that, and from the pinning thread itself it returns at once and leaves the release to the
      pin's end, so a section that asks for the exit never deadlocks. A section must never wait on a thread that is
      in the exit.
    - A pin keeps the locks; only admitted(acquisition), asked by the pinning thread as the last step before its
      effects, lets it act. It and the exit are one ordered decision under the condition: an exit before it means no
      admission, and an exit after it lets the admitted section finish under the still-held locks. Until that pin
      ends, held(acquisition) still answers its thread, and only it, so the section can observe and settle what it
      did; nothing else (no claim, pin or admission) is given after the exit.
    Without pins (every user but the deploy guard) exit closes the descriptors at once, as it always has."""

    def __init__(self, spawn):
        self.spawn, self.lock, self.released, self.why = spawn, LockState.UNKNOWN, False, None
        self.descriptors = array("i")
        self.acquisition = None
        self._used = self._exited = self._claimed = False
        self._pins, self._lifecycle = [], threading.Condition()

    def current(self, acquisition):
        """Whether acquisition is this lease's grant now, with no exit asked for."""
        with self._lifecycle:
            return acquisition is not None and acquisition is self.acquisition and not self._exited

    def held(self, acquisition):
        """acquisition's descriptors while it is current, or to the thread of its admitted section until that ends,
        else None: read in one step with the grant."""
        with self._lifecycle:
            me = threading.get_ident()
            serving = acquisition is not None and acquisition is self.acquisition and any(
                pin.thread == me and pin.admitted for pin in self._pins)
            return tuple(self.descriptors) if serving or self.current(acquisition) else None

    def claim(self, acquisition):
        """Give the current grant to one holder: True the first time only."""
        with self._lifecycle:
            if not self.current(acquisition) or self._claimed:
                return False
            self._claimed = True
            return True

    @contextmanager
    def pinned(self, acquisition):
        """A block that keeps acquisition's descriptors open until it ends: True only while that grant is current."""
        pin, pinned = Pin(threading.get_ident()), False
        try:  # From before the pin is added, so an asynchronous exception never leaves it behind.
            with self._lifecycle:
                pinned = self.current(acquisition)
                if pinned:
                    self._pins.append(pin)
            yield pinned
        finally:
            if pinned:
                with self._lifecycle:
                    if pin in self._pins:  # Not yet added if interrupted between the two.
                        self._pins.remove(pin)
                        if self._exited and not self._pins:
                            self._release()

    def admitted(self, acquisition):
        """The final admission of the calling thread's (innermost) pinned section: True only while the grant is
        current, and then recorded on that pin until it ends."""
        with self._lifecycle:
            mine = [pin for pin in self._pins if pin.thread == threading.get_ident()]
            if not mine or not self.current(acquisition):
                return False
            mine[-1].admitted = True
            return True

    def __enter__(self):
        try:
            self.acquire()
        except LeaseBusy:
            raise  # Not this block's lease to end.
        except BaseException:
            self.__exit__()
            raise
        return self

    def __exit__(self, *_):
        with self._lifecycle:
            self._used = self._exited = True  # Nothing is acquired, claimed, pinned or admitted after an exit.
            self._lifecycle.notify_all()
            if all(pin.thread != threading.get_ident() for pin in self._pins):
                self._lifecycle.wait_for(lambda: not self._pins)
            if not self._pins:
                self._release()

    def _release(self):
        self._lifecycle.notify_all()
        self.acquisition, descriptors = None, list(self.descriptors)
        del self.descriptors[:]
        close_all(descriptors)

    def acquire(self):
        with self._lifecycle:
            if self._used:
                raise LeaseBusy("a Lease is acquired once: take a new one")
            self._used = True
        received, holder, lock, why = array("i"), None, LockState.UNKNOWN, None
        try:
            owner, broker = socket.socketpair()
            with owner, broker:
                # Only standard descriptors survive sudo. Use stdin as the private descriptor channel.
                holder = self.spawn([*SUDO, "/usr/bin/python3", "-B", str(HELPER), "--lease"], stdin=broker,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
                broker.close()
                owner.settimeout(LEASE_TIMEOUT)
                size = received.itemsize
                message, ancillary, msg_flags, _ = owner.recvmsg(
                    1, socket.CMSG_SPACE(LEASE_DESCRIPTORS * size), socket.MSG_CMSG_CLOEXEC)
                for level, kind, data in ancillary:
                    if (level, kind) == (socket.SOL_SOCKET, socket.SCM_RIGHTS):
                        received.frombytes(data[:len(data) // size * size])
                truncated = bool(msg_flags & socket.MSG_CTRUNC)
                if message == LEASE_GRANTED and len(received) == LEASE_DESCRIPTORS and not truncated:
                    lock = LockState.FREE
                elif message == LEASE_REFUSED and not received and not truncated:
                    lock = LockState.HELD
                else:
                    why = f"{LEASE_UNAVAILABLE}: the broker sent no usable descriptors"
        except OSError as error:
            why = f"{LEASE_UNAVAILABLE}: {error.strerror or type(error).__name__}"
        finally:
            with self._lifecycle:
                if self._exited:  # An exit came first: nothing is published.
                    lock, why = LockState.UNKNOWN, f"{LEASE_UNAVAILABLE}: released while being acquired"
                self.lock, self.why = lock, why
                if lock is LockState.FREE:
                    self.descriptors[:], self.acquisition = array("i", received), object()
                    del received[:]
            try:
                close_all(received)  # Never published: nothing else holds or sees them.
            finally:
                self.released = holder is None or end_lease(holder)


def end_lease(holder):
    """Reap the descriptor broker, with bounded waits. Its exit does not release transferred locks."""
    try:
        for stop in (lambda: None, holder.terminate, holder.kill):
            stop()
            try:
                holder.wait(timeout=LEASE_TIMEOUT)
                return True
            except subprocess.TimeoutExpired:
                continue
    except (PermissionError, ProcessLookupError):
        pass
    return False


class Reapplier:
    def __init__(self, fleet, journal, state_dir):
        self.fleet, self.journal = fleet, journal
        self.state_dir = state_dir

    def state(self, name):
        return unit_state(*self.fleet.show(name, PROPERTIES))

    def launch(self, fault, units):
        """Record the run and its units, then queue its unit, named from the run as stored, and return the run: the
        pass is held while it runs. Whether systemd took it is read from the unit, not this call, which can time out
        after the job was queued."""
        run = self.journal.begin(fault, units, launch_at=self.fleet.boot_clock())
        from engineer_jobs import conflicts
        if conflicts(self.journal, self.fleet):
            self.journal.withdraw(run)
            return None
        self.fleet.root(*launch_argv(unit(run)), timeout=30)
        return run

    def receipt(self, name):
        """The completed Repair, a recorded RECEIPT_STARTED, MISSING, or RECEIPT_UNREADABLE."""
        try:
            data = self.fleet.read(receipt_path(self.state_dir, name))
        except FileNotFoundError:
            return MISSING
        except OSError:
            return RECEIPT_UNREADABLE
        return decode_receipt(data)

    def poll(self):
        """None with no reapply pending, else resolve() for it. The first poll only says whether to try settlement:
        under the lease, the settlement resolves the run again and commits what is true then."""
        run = self.journal.pending(Action.REAPPLY)
        return None if run is None else self.resolve(run)

    def held(self, run, reason=None):
        """The Hold of run, with reason: the one reading of how long it has run, on the boot clock it launched from."""
        checked_at, launch = self.fleet.boot_clock(), run.launch_at
        elapsed = checked_at.seconds - launch.seconds if launch and launch.boot_id == checked_at.boot_id else None
        return Hold(run, reason, elapsed)

    def resolve(self, run):
        """Hold while run's unit waits or cannot be shown; otherwise use the receipt.
        A unit absent without a receipt can still appear during LAUNCH_GRACE on the boot it launched from.
        An unreadable receipt leaves the run pending for another pass; a completed receipt settles it, whatever the
        unit's exit. The unit's exit only interprets a missing or start-only receipt: with
        none, a BUSY or refusing helper stopped before install.sh (its own Repair), any other finished unit stopped
        before the installer ran (NOT_STARTED), and one gone is LOST if systemd showed it before (recorded against the
        run), else NEVER_SHOWN. With a recorded start, a normal zero exit proves success; otherwise the run is
        INCOMPLETE for a unit that finished or INTERRUPTED for one gone."""
        name = unit(run)
        waiting = self.held(run)
        state = self.state(name)
        shown = state in (WAITING, ENDED) or isinstance(state, Repair)  # What systemctl showed, never its silence.
        if shown and self.journal.status(REAPPLY_SHOWN) != name:
            self.journal.set_status(REAPPLY_SHOWN, name)
        if state in (WAITING, UNREADABLE):
            return waiting
        found = self.receipt(name)
        if found == RECEIPT_UNREADABLE:
            return waiting._replace(reason=RECEIPT_UNREADABLE)
        if found == MISSING:
            if state is None:
                if waiting.elapsed is not None and waiting.elapsed < LAUNCH_GRACE:
                    return waiting
                return Settle(run, LOST if self.journal.status(REAPPLY_SHOWN) == name else NEVER_SHOWN)
            return Settle(run, state if isinstance(state, Repair) and refused(state) else NOT_STARTED)
        if found != RECEIPT_STARTED:
            return Settle(run, found)
        if isinstance(state, Repair) and state.status is RepairStatus.APPLIED:
            return Settle(run, state)
        return Settle(run, INTERRUPTED if state is None else INCOMPLETE)

    def sweep(self):
        """The root helper discovers, unloads and cleans up old reapply units. Keep the pending run's full name."""
        pending = self.journal.pending(Action.REAPPLY)
        keep = (unit(pending),) if pending else ()
        return self.fleet.root("/usr/bin/python3", "-B", HELPER, "--sweep", *keep).returncode
