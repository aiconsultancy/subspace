"""The deploy executor's guard (engineer_deploy_apply.Guard, SUB-DOC-10 revision 9 §2) over the Engineer's existing
installation lease: the setup and installer locks that engineer_reapplier.Lease takes through the root broker
(engineer_reapply_unit.send_lease) and holds as locked file descriptions. It is unwired: nothing calls it outside
tests, and no timer, socket or entry point reaches it.

    with held(lease, paths, pause=…, store=…, handoff=…, db=…) as guard:   one owner, one lifetime
        engineer_deploy_apply.tick(db, deploy_id, Ports(guard, apply, identities))

The rules:
- The authority is the broker's lease, trusted as its contract states: an entered engineer_reapplier.Lease whose
  lock is FREE holds both locked file descriptions, setup lock then installer lock, in its descriptors, until its
  __exit__ closes them and empties that array. The guard never takes, retakes or tests a lock (no flock call of
  any kind), creates none and asks for no privilege, so the existing order and every interlock are unchanged.
- One lifetime. At creation the guard records the lease's two descriptors and the identity (device, inode) of the
  file each one is. Its token, random for this guard, is valid only while, at every read-only check: the lease is
  the same object, still FREE, still holding exactly those two distinct descriptors in that order, each still the
  same regular file, and each lock path still naming it. The first check that fails ends the token for good:
  nothing, not even the path or descriptor coming back, restores it. Leaving held(), or the lease's own exit,
  ends it too. These checks only detect the lease ending or the files being replaced; the lease's contract, not
  them, is what says the locks are held. They cannot see a descriptor closed outside the lease and its number reused
  for the same file: nothing in this process may close the lease's descriptors but its own exit.
- One owner per acquisition. The lease's grant (engineer_reapplier.Lease: acquisition, claim, pinned) is claimed by
  one guard only, once, and only while it is current: a second or nested guard over the same grant, even after the
  first ends, or a guard that read a grant since released, never has a token, so it runs no section, effect or
  receipt. Only a guard that passes every check claims it. A genuinely new grant can be claimed again. The guard
  serves only the thread that created it (calls from any other are refused without ending it), and one section at
  a time.
- close() ends the guard, and belongs to its owner too: from any other thread it raises RuntimeError and changes
  nothing (a supervisor elsewhere stops work through the lease's own exit, which waits for an admitted section).
  The owner is the thread that created the guard, known by thread-local state, so a later thread that reuses its
  thread ID is not the owner. holding() too answers only the owner: on any other thread it is False and changes
  nothing, so a thread that has asked for the lease's exit cannot end the owner's token mid-section. close() sets
  a permanent closed flag: from then on ready() refuses, so no section starts or is admitted. Outside a section it
  ends the token at once. While a section holds the guard's section lock, from its first check through its pause
  hold, resources and pin, the end of the token is deferred: the section keeps its token until it has settled and
  released them, and the guard ends before the section lock is released, so nothing can start in between. The
  boundary is the closed check just after the lease's admission: a close() that returned before it runs nothing,
  and one after it lets the admitted work run and settle. A second close() does nothing. Leaving held() on another
  thread only sets the flag (the owner's section, if any, ends the token), so it never raises over the body's own
  exception.
- Each section pins the grant: a lease exit asked for during work ends the token at once, so nothing new starts,
  but the locks stay held until the section, its observation, journal writes, receipt settlement and pause hold
  included, has ended; the exit waits for it from another thread, and from work itself is completed as the section
  unwinds. The lease takes no new grant meanwhile.
- guarded(lease, generation, work) runs work() only for this guard's current token, only while no other section runs
  in it, and only outside a transaction, since no SQLite transaction may span an external effect: each journal write
  in work is its own. With None, the recovery path, the lease alone is enough and the pause is not consulted, so a
  lost pause never blocks recovery. With a generation, the apply path, work runs inside the pause port's
  hold(generation): a held context, not an answer at one moment (the Pause protocol), whose exit is told of an error
  from work but can never suppress it (_Unsuppressed). On both paths, immediately
  before admission (for apply, after the hold is entered, which may itself have ended them), the closed flag, the
  lease, the owner and the transaction state are checked again. Last, the lease admits the section
  (engineer_reapplier.Lease.admitted), with the closed flag checked straight after it, in one decision with its
  exit: an exit before that runs nothing, and one after it lets the admitted section finish under the held locks,
  its own token still valid in its own thread (and nowhere else) until it ends, so it can observe, retain and
  settle what it did. Its answer is work's; a refusal is False,
  having run nothing. Once work has
  returned an Outcome, a failure of the pause hold's exit or of the pin's descriptor release no longer replaces it:
  the outcome stands and a Cleanup (the step (including resource release) and the exception's type name) is added to cleanups. When work and resource release both fail, the work error wins and the resource failure is recorded.
  For pause and lease cleanup before settlement (a
  refusal, any other answer, or work raising) such a failure is raised as it always was; BaseException never stops.
- The locks are held for all of work, from the intent's commit through the effect, its observation, the durable
  receipt and the committed settlement, because the descriptions stay open for the guard's lifetime: a contender
  that takes the same locks waits or is refused until held() ends.
- handoff and retain are the injected capture proof and recovery store (engineer_deploy_apply.captured_handoff and
  a store that pins the recovery point), and fenced the pause's observation. Each is asked only for the owner, while
  the token holds (in an admitted section, until it ends); otherwise it is unknown (None). A port that raises, or
  answers anything but True or False, is unknown.

What this guard does not do (later slices):
- It excludes only writers that take the same two locks: install.sh, subspace-setup, the reapply unit and the
  Engineer's own repairs. The apply, identity-retirement and recovery adapters, the pause and service adapters and
  the recovery store must take part (check the lease and generation atomically with their first effect) before any
  of them is wired; nothing here makes another writer wait.
- The pause's exclusion is its adapter's, and it is narrow: Stargate refuses any other owner's claim or write while
  this generation's record is active, but an account can edit or delete its own marker. That is detected after the
  effect, when the apply driver asks fenced() again before it settles (a lost pause goes to recovery), not
  prevented. The pause keeps new work from being admitted; the files are the installation lease's. The apply
  adapter still rechecks the generation atomically.
- No crash recovery beyond the apply driver's own journal rules, no root or descriptor transfer of its own, and no
  installer replacement or repository rollback.
"""

from contextlib import ExitStack, contextmanager
import os
import secrets
import stat
import threading
from typing import ContextManager, NamedTuple, Protocol

from engineer_deploy_apply import Outcome
from engineer_model import INSTALL_LOCK, SETUP_LOCK
from engineer_reapplier import Lease, LockState

LOCK_PATHS = (SETUP_LOCK, INSTALL_LOCK)  # in the broker's order (engineer_reapply_unit.installer_locks)


class Cleanup(NamedTuple):
    """A cleanup step that failed after work established its Outcome: the pause hold's exit ("pause") or the pin's
    deferred descriptor release ("release") or guarded resource cleanup ("resource"), and the exception's type name only, never its message."""
    step: str
    error: str


class Pause(Protocol):
    def owns(self, generation: str) -> bool:
        """Whether generation owns the pause now: an observation (fenced), never permission to act."""

    def hold(self, generation: str) -> ContextManager[bool]:
        """A block that gives True only when generation owns the pause on entry, else False. Until it ends, another
        owner cannot take or end the pause (Stargate refuses it while this owner's record is active); an account's
        own edit of its marker is not prevented, only detected afterwards by owns() (fenced)."""


def answer(method, *args):
    """True or False from an injected port, else None (it raised or answered anything else)."""
    try:
        found = method(*args)
    except Exception:  # noqa: BLE001 - an injected port: anything it raises is unknown
        return None
    return found if type(found) is bool else None


def identity(descriptor):
    """(device, inode) of the regular file descriptor is open on; ValueError otherwise."""
    info = os.fstat(descriptor)
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("not a regular file")
    return info.st_dev, info.st_ino


class _Unsuppressed:
    """An injected context manager, entered and left on its own terms, except that its exit can never suppress an
    exception: work's own error always reaches the caller, whatever the exit answers. Both methods are looked up on
    its type when it is wrapped, as ExitStack.enter_context does, so one that is not a context manager is refused
    (TypeError) before anything is entered."""

    def __init__(self, manager):
        kind = type(manager)
        try:
            self._enter, self._exit = kind.__enter__, kind.__exit__
        except AttributeError:
            raise TypeError(f"{kind.__qualname__} does not support the context manager protocol") from None
        self.manager = manager

    def __enter__(self):
        return self._enter(self.manager)

    def __exit__(self, kind, error, trace):
        self._exit(self.manager, kind, error, trace)
        return False


class _Section:
    """One exclusive resource, acquired lazily and held until work settles."""

    def __init__(self, owner, lease, generation):
        self.owner = owner
        self.lease, self.generation = lease, generation
        self._resources = ExitStack()
        self._resource = None

    def close(self):
        self._resources.close()

    def retain(self, provider, key):
        if self.owner.section() is not self:
            raise RuntimeError("Expired deployment section")
        if self._resource is None:
            self._resource = (provider, key, self._resources.enter_context(provider(key)))
        source, captured, value = self._resource
        if source is not provider or captured != key:
            raise ValueError("Guarded resource changed")
        return value


class InstallationGuard:
    """engineer_deploy_apply.Guard over one entered installation lease (the module docstring)."""

    def __init__(self, lease, paths, *, pause, store, handoff, db):
        self._lease, self._paths = lease, tuple(os.fspath(path) for path in paths)
        self._pause, self._store, self._handoff, self._db = pause, store, handoff, db
        self._owner, self._section = threading.local(), threading.Lock()
        self._owner.mine = True  # Thread-local: never true on another thread, even one that reuses this one's ID.
        self._token = self._held = self._active = None
        self._closed = False
        self.cleanups = []  # Resource failures also preserve an interrupted work exception.
        try:
            acquisition = lease.acquisition if type(lease) is Lease else None
            descriptors = (lease.held(acquisition) or ()) if acquisition is not None else ()
            files = tuple(identity(descriptor) for descriptor in descriptors)
        except (OSError, ValueError, TypeError):
            return
        if (len(descriptors) == len(self._paths) == 2 and len(set(descriptors)) == 2 and len(set(files)) == 2
                and all(type(descriptor) is int for descriptor in descriptors)):
            self._held = acquisition, descriptors, files
            # Only a lease that passes every check is claimed, so a refused guard never uses up its grant.
            if self.holding() and lease.claim(acquisition):
                self._token = secrets.token_hex(16)
            else:
                self._held = None

    def owner(self):
        return getattr(self._owner, "mine", False)

    def close(self):
        """End the guard (the module docstring): owner only, permanent, deferred while a section runs, idempotent."""
        if not self.owner():
            raise RuntimeError("Only the deployment guard's owner can close it")
        self._closed = True
        if not self._section.locked():
            self._held = self._token = None  # Otherwise the section ends the token before it unlocks.

    def holding(self):
        """The read-only check (the module docstring): False, and the token ended for good, on its first failure.
        On any thread but the owner's, False with nothing changed."""
        recorded = self._held  # Read once: a close() may clear it between two reads.
        if recorded is None or not self.owner():
            return False
        acquisition, descriptors, files = recorded
        try:
            held = (self._lease.held(acquisition) == descriptors and self._lease.lock is LockState.FREE
                    and tuple(identity(descriptor) for descriptor in descriptors) == files
                    and tuple((named.st_dev, named.st_ino) for named in
                              (os.stat(path, follow_symlinks=False) for path in self._paths)) == files)
        except (OSError, ValueError, TypeError):
            held = False
        if not held:
            self._held = self._token = None
        return held

    def lease(self):
        if (not self.owner() or self._token is None or self._closed and not self._section.locked()
                or not self.holding()):
            return None  # Closed outside a section (held() left elsewhere, say): ended, whatever the token.
        return self._token  # Read again: None if a close() ended it meanwhile.

    def ready(self, lease):
        """Whether work may start now: not closed, this owner's current token, outside a transaction."""
        return not self._closed and lease == self.lease() and not self._db.in_transaction

    def guarded(self, lease, generation, work):
        if lease is None or not self.ready(lease):
            return False
        if not self._section.acquire(blocking=False):
            return False  # Another section runs in this guard: one owner at a time.
        try:
            held = self._held
            if held is None:
                return False
            done = []  # work's answer, once it has returned
            # The pin keeps this grant's locks from being released until the section, pause hold included, ends.
            try:
                with self._lease.pinned(held[0]) as pinned:
                    try:
                        return self._section_in(pinned, held[0], lease, generation, work, done)
                    except Exception as error:  # noqa: BLE001 - only after an established outcome (settled)
                        return self.settled(done, "pause", error)
            except Exception as error:  # noqa: BLE001 - the pin's own release: only after an established outcome
                return self.settled(done, "release", error)
        finally:
            try:
                if self._closed:  # A close() during the section: it has settled and released everything it held.
                    self._held = self._token = None
            finally:
                self._section.release()  # Only after the token has ended: nothing can start in between.

    def _section_in(self, pinned, acquisition, lease, generation, work, done):
        with ExitStack() as stack:
            if not pinned or not self.ready(lease):
                return False
            if generation is not None:  # Apply needs the pause held too; recovery the lease alone.
                try:
                    hold = stack.enter_context(_Unsuppressed(self._pause.hold(generation)))
                except Exception:  # noqa: BLE001 - an injected port: a hold that cannot be entered is no hold
                    return False
                if hold is not True:
                    return False
            # On both paths ready() (the closed flag, token, owner and state) is checked again immediately before the
            # lease's own admission, which is ordered with its exit; for apply it is also the check after the hold
            # was entered, which may itself have ended them. The closed check straight after admission is the close
            # boundary (the module docstring): a close() that returned before it runs nothing; one after it is a
            # close during work, which settles first.
            if not self.ready(lease) or not self._lease.admitted(acquisition) or self._closed:
                return False
            self._active = section = _Section(self, lease, generation)  # Reachable only from admitted work.
            try:
                done.append(work())
                return done[0]
            finally:
                self._active = None
                # close() never gives the provider a chance to suppress a work exception.
                try:
                    section.close()
                except Exception as error:
                    if not done:
                        self.cleanups.append(Cleanup("resource", type(error).__name__))
                    else:
                        self.settled(done, "resource", error)

    def section(self) -> _Section:
        """Only the current owner can acquire a resource inside admitted work."""
        if self.lease() is None or self._active is None or self._db.in_transaction:
            raise RuntimeError("Outside guarded deployment work")
        return self._active

    def settled(self, done, step, error):
        """work's Outcome when a cleanup step failed after it, with a sanitised Cleanup kept in cleanups; otherwise
        (nothing established: a refusal, False, or work raising) the failure is raised, as before, and so unknown."""
        if not done or not isinstance(done[0], Outcome):
            raise error
        self.cleanups.append(Cleanup(step, type(error).__name__))
        return done[0]

    def handoff(self, deploy, admit):
        return self._handoff(deploy, admit) if self.lease() is not None else None

    def retain(self, handoff):
        return answer(self._store.retain, handoff) if self.lease() is not None else None

    def fenced(self, handoff):
        return answer(self._pause.owns, handoff.generation) if self.lease() is not None else None


@contextmanager
def held(lease, paths=LOCK_PATHS, *, pause, store, handoff, db):
    """The guard for one entered lease (an engineer_reapplier.Lease, entered by the caller, who also exits it), ended
    before the caller releases the lease."""
    guard = InstallationGuard(lease, paths, pause=pause, store=store, handoff=handoff, db=db)
    try:
        yield guard
    finally:
        if guard.owner():
            guard.close()
        else:
            guard._closed = True  # Left on another thread: never raise over the body; ready() refuses from now on.
