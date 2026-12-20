"""Stop setup's process group before the host's confirmation window begins."""

import os
import select
import signal
import sys
import tempfile
import time


def watch(pipe, group, deadline, upload):
    pending = b""
    while True:
        left = deadline - time.monotonic()  # The rollback timer's clock (host_upload.arm_deadline).
        if left <= 0 or not select.select([pipe], [], [], left)[0]:
            marker = None
            try:
                with tempfile.NamedTemporaryFile(dir=upload, delete=False) as staged:
                    marker = staged.name
            finally:
                try:
                    os.killpg(group, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            # Only publish evidence after signalling the group.
            if marker is not None:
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
