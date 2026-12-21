"""Verify disposable installer workspace storage inside the transient unit."""

import os
import subprocess
import sys

# The guard's own refusal, unique among what the caller can see: Python's 1 and 2, env's 125-127, signals' 128 and
# up, systemd's 200 and up, and the 125 the Engineer's command runner returns for a launch failure or timeout.
MOUNT_REFUSED = 3


def bounded_tmpfs(filesystem, stats, max_bytes, max_inodes):
    return (filesystem == "tmpfs" and 0 < stats.f_blocks * stats.f_frsize <= max_bytes
            and 0 < stats.f_files <= max_inodes)


def main(args):
    path, size, inodes, *argv = args
    resolved = os.path.realpath(path)
    try:
        mount = subprocess.run(("/usr/bin/findmnt", "-n", "-o", "FSTYPE", "--mountpoint", resolved),
                               capture_output=True, check=True, text=True)
        if not bounded_tmpfs(mount.stdout.strip(), os.statvfs(resolved), int(size), int(inodes)):
            return MOUNT_REFUSED
    except (OSError, ValueError, subprocess.SubprocessError):
        return MOUNT_REFUSED
    # Reserve MOUNT_REFUSED for the guard. No shell, and a recipe's exit status cannot impersonate it.
    try:
        return int(subprocess.run(argv, check=False).returncode != 0)
    except OSError:
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
