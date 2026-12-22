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
- One owner. The guard serves only the thread that created it (calls from any other are refused, without ending
  it), and one guarded section at a time.
- guarded(lease, generation, work) runs work() only for this guard's current token, only while no other work runs in
  it (one execution owner: a nested or concurrent section is refused), and only when the connection is outside a
  transaction, since no SQLite transaction may span an external effect: each journal write in work is its own. With
  a generation, the apply path, the pause port must say that generation still owns the pause; with None, the
  recovery path, the lease alone is enough, so a lost pause never blocks recovery. Its answer is work's; a refusal
  is False, having run nothing.
- The locks are held for all of work, from the intent's commit through the effect, its observation, the durable
  receipt and the committed settlement, because the descriptions stay open for the guard's lifetime: a contender
  that takes the same locks waits or is refused until held() ends.
- handoff and retain are the injected capture proof and recovery store (engineer_deploy_apply.captured_handoff and
  a store that pins the recovery point); retain is asked only while the locks are held, else it is unknown. fenced
  asks the pause port. A port that raises, or answers anything but True or False, is unknown.

What this guard does not do (later slices):
- It excludes only writers that take the same two locks: install.sh, subspace-setup, the reapply unit and the
  Engineer's own repairs. The apply, identity-retirement and recovery adapters, the pause and service adapters and
  the recovery store must take part (check the lease and generation atomically with their first effect) before any
  of them is wired; nothing here makes another writer wait.
- It does not hold the pause; the quiesce entry does, and the apply adapter rechecks the generation atomically.
- No crash recovery beyond the apply driver's own journal rules, no root or descriptor transfer of its own, and no
  installer replacement or repository rollback.
"""

from contextlib import contextmanager
import os
import secrets
import stat
import threading

from engineer_model import INSTALL_LOCK, SETUP_LOCK
from engineer_reapplier import Lease, LockState

LOCK_PATHS = (SETUP_LOCK, INSTALL_LOCK)  # in the broker's order (engineer_reapply_unit.installer_locks)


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


class InstallationGuard:
    """engineer_deploy_apply.Guard over one entered installation lease (the module docstring)."""

    def __init__(self, lease, paths, *, pause, store, handoff, db):
        self._lease, self._paths = lease, tuple(os.fspath(path) for path in paths)
        self._pause, self._store, self._handoff, self._db = pause, store, handoff, db
        self._owner, self._section = threading.get_ident(), threading.Lock()
        self._token = self._held = None
        try:
            descriptors = tuple(lease.descriptors) if type(lease) is Lease else ()
            files = tuple(identity(descriptor) for descriptor in descriptors)
        except (OSError, ValueError, TypeError):
            return
        if (len(descriptors) == len(self._paths) == 2 and len(set(descriptors)) == 2 and len(set(files)) == 2
                and all(type(descriptor) is int for descriptor in descriptors)):
            self._held = descriptors, files
            self._token = secrets.token_hex(16) if self.holding() else None

    def close(self):
        self._token = None

    def holding(self):
        """The read-only check (the module docstring): False, and the token ended for good, on its first failure."""
        if self._held is None:
            return False
        descriptors, files = self._held
        try:
            held = (self._lease.lock is LockState.FREE and tuple(self._lease.descriptors) == descriptors
                    and tuple(identity(descriptor) for descriptor in descriptors) == files
                    and tuple((named.st_dev, named.st_ino) for named in
                              (os.stat(path, follow_symlinks=False) for path in self._paths)) == files)
        except (OSError, ValueError, TypeError):
            held = False
        if not held:
            self._held = self._token = None
        return held

    def lease(self):
        if threading.get_ident() != self._owner or self._token is None or not self.holding():
            return None
        return self._token

    def guarded(self, lease, generation, work):
        if lease is None or lease != self.lease():
            return False
        if not self._section.acquire(blocking=False):
            return False  # Another section runs in this guard: one owner at a time.
        try:
            if self._db.in_transaction:
                return False
            if generation is not None and answer(self._pause.owns, generation) is not True:
                return False
            return work()
        finally:
            self._section.release()

    def handoff(self, deploy, admit):
        return self._handoff(deploy, admit)

    def retain(self, handoff):
        return answer(self._store.retain, handoff) if self.lease() is not None else None

    def fenced(self, handoff):
        return answer(self._pause.owns, handoff.generation)


@contextmanager
def held(lease, paths=LOCK_PATHS, *, pause, store, handoff, db):
    """The guard for one entered lease (an engineer_reapplier.Lease, entered by the caller, who also exits it), ended
    before the caller releases the lease."""
    guard = InstallationGuard(lease, paths, pause=pause, store=store, handoff=handoff, db=db)
    try:
        yield guard
    finally:
        guard.close()
