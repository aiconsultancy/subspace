"""Stop setup's process group before the host's confirmation window begins."""

import os
from pathlib import Path
import select
import signal
import sys
import tempfile
import time

# How long the watchdog waits, after the kill, for every process of the group to have exited before it says so.
GROUP_EXIT_SECONDS = 10


def group_exited(group, proc=Path("/proc")):
    """Whether no process of group is left but zombies, which can write nothing more."""
    for stat in proc.glob("[0-9]*/stat"):
        try:
            fields = stat.read_text().rsplit(")", 1)[1].split()
        except (OSError, IndexError):
            continue  # Gone meanwhile.
        if int(fields[2]) == group and fields[0] != "Z":
            return False
    return True


def wait_for_exit(group, seconds=None):
    """Whether group has exited within seconds (GROUP_EXIT_SECONDS) of the kill."""
    deadline = time.monotonic() + (GROUP_EXIT_SECONDS if seconds is None else seconds)
    while not group_exited(group):
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.05)
    return True


def watch(pipe, group, deadline, upload):
    pending = b""
    while True:
        left = deadline - time.monotonic()  # The rollback timer's clock (host_upload.arm_deadline).
        if left <= 0 or not select.select([pipe], [], [], left)[0]:
            try:
                os.killpg(group, signal.SIGKILL)
            except ProcessLookupError:
                pass
            # The marker means the writer has gone: published only once every process of the group has exited, the
            # receipt's writer included, else not at all, so the hosts treat the outcome as unknown.
            if wait_for_exit(group):
                with tempfile.NamedTemporaryFile(dir=upload, delete=False) as staged:
                    marker = staged.name
                os.replace(marker, os.path.join(upload, "setup-stopped"))
            return
        data = os.read(pipe, 256)
        if not data:
            return
        *lines, pending = (pending + data).split(b"\n")
        for line in lines:
            deadline = float(line)


if __name__ == "__main__":
    watch(int(sys.argv[1]), int(sys.argv[2]), float(sys.argv[3]), sys.argv[4])
