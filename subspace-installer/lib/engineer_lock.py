"""Separate advisory locks for health passes and short model queue transitions."""

from contextlib import contextmanager
import fcntl


@contextmanager
def pass_lock(lock, *, wait=False):
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
    except BlockingIOError:
        yield False
        return
    try:
        yield True
    finally:
        fcntl.flock(lock, fcntl.LOCK_UN)
