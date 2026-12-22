"""The deploy executor's guard (engineer_deploy_apply.Guard, SUB-DOC-10 revision 9 §2) over the Engineer's existing
installation lease: the setup and installer locks that engineer_reapplier.Lease takes through the root broker
(engineer_reapply_unit.send_lease) and holds as locked file descriptions. It is unwired: nothing calls it outside
tests, and no timer, socket or entry point reaches it.

    with held(lease, paths, pause=…, store=…, handoff=…, db=…) as guard:   one owner, one lifetime
        engineer_deploy_apply.tick(db, deploy_id, Ports(guard, apply, identities))

The rules:
- One lifetime. The caller enters the lease (Fleet.lease()) and the guard for one tick; the guard holds no lock of
  its own and never takes a lock again, so the existing order (setup lock, then installer lock, by the broker) and
  every interlock that takes those locks are unchanged. Leaving held() ends the guard before the lease releases.
- Ownership is the held locks, not a PID or a time. lease() gives a token, random for this guard, only while: the
  lease reports both locks free and transferred, its two descriptions are still open, each still holds its
  exclusive lock, and each is still the file its path names (a replaced lock file is a lock nobody else takes).
  Any doubt gives None, and the apply driver then does nothing.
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
import fcntl
import os
import secrets
import stat
import threading

from engineer_model import INSTALL_LOCK, SETUP_LOCK
from engineer_reapplier import LockState

LOCK_PATHS = (SETUP_LOCK, INSTALL_LOCK)  # in the broker's order (engineer_reapply_unit.installer_locks)


def answer(method, *args):
    """True or False from an injected port, else None (it raised or answered anything else)."""
    try:
        found = method(*args)
    except Exception:  # noqa: BLE001 - an injected port: anything it raises is unknown
        return None
    return found if type(found) is bool else None


class InstallationGuard:
    """engineer_deploy_apply.Guard over one held installation lease (the module docstring)."""

    def __init__(self, lease, paths, *, pause, store, handoff, db):
        self._lease, self._paths = lease, tuple(os.fspath(path) for path in paths)
        self._pause, self._store, self._handoff, self._db = pause, store, handoff, db
        self._section = threading.Lock()
        self._token = secrets.token_hex(16) if self.holding() else None

    def close(self):
        self._token = None

    def holding(self):
        """Whether the lease still holds both locks on the files their paths name."""
        descriptors = tuple(getattr(self._lease, "descriptors", ()))
        if getattr(self._lease, "lock", None) is not LockState.FREE or len(descriptors) != len(self._paths):
            return False
        try:
            for descriptor, path in zip(descriptors, self._paths):
                held, named = os.fstat(descriptor), os.stat(path, follow_symlinks=False)
                if not stat.S_ISREG(held.st_mode) or (held.st_dev, held.st_ino) != (named.st_dev, named.st_ino):
                    return False
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)  # Ours already: never blocks or waits.
        except OSError:
            return False
        return True

    def lease(self):
        return self._token if self._token is not None and self.holding() else None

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
    """The guard for one entered lease, ended before the caller releases the lease."""
    guard = InstallationGuard(lease, paths, pause=pause, store=store, handoff=handoff, db=db)
    try:
        yield guard
    finally:
        guard.close()
