"""Lightweight filesystem and process helpers shared by the installer and its checks."""

import stat
import subprocess


def installed_exactly(path, content, mode, uid, gid):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    return (stat.S_ISREG(info.st_mode) and info.st_uid == uid and info.st_gid == gid
            and stat.S_IMODE(info.st_mode) == mode and path.read_bytes() == content.encode())


def account_matches(state, user, home, current):
    """Whether the Linux account matches its fleet registration. Unreadable records raise OSError."""
    try:
        uid = (state / "identity" / user).read_text().strip()
    except FileNotFoundError:
        return False
    return uid == str(current.pw_uid) and current.pw_dir == str(home)


def run(*args, timeout=8, capture=False, input=None):
    """Run a command directly; launch failures and timeouts are exit status 125."""
    try:
        return subprocess.run(args, timeout=timeout, check=False, input=input, text=True,
                              stdin=subprocess.DEVNULL if input is None else None,
                              stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                              stderr=subprocess.PIPE if capture else subprocess.DEVNULL, errors="replace")
    except (OSError, subprocess.TimeoutExpired):
        return subprocess.CompletedProcess(args, 125, "")
