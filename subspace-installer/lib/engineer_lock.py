"""Prevent overlapping health passes without blocking the model worker."""

from contextlib import contextmanager
import fcntl


@contextmanager
def pass_lock(lock):
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        yield False
        return
    try:
        yield True
    finally:
        fcntl.flock(lock, fcntl.LOCK_UN)
