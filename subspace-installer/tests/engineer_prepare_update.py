#!/usr/bin/python3 -IS
"""Chief Engineer prepare-update acceptance on a disposable fleet VM (installer README, "Chief Engineer acceptance").

Run as root, as the script itself, from a trusted, root-owned clean source archive:

  engineer_prepare_update.py --yes

It checks its start and its archive before it imports anything else from it (unisolated_start, untrusted_source),
then exercises the update unit with fixture inputs from the archive, never touching the installed Engineer. It needs
--yes and the marker file /etc/subspace-disposable. Shareable evidence goes to /root/engineer-acceptance/.
"""

# The first line starts /usr/bin/python3 isolated (-I) and without site (-S): no inherited PYTHONPATH or startup
# customisation, no user or system site directory (.pth files) and not this script's own directory reach the
# interpreter. Only the standard library is on sys.path until the archive is proved.
import os
import stat
import sys

INTERPRETER = "/usr/bin/python3"
# What root imports or reads from the archive, walked whole; the fixture inputs it stages from elsewhere in the
# archive are checked again as each is opened (engineer_acceptance_update.archive_input).
IMPORTED = ("subspace-installer",)


def unisolated_start(invoked):
    """Why this interpreter's start could have run code from outside a trusted archive before this script, or None:
    /usr/bin/python3 itself, started isolated and without site (-IS, as the first line asks), and the script reached
    by a path with no link and no .. in it."""
    if not (sys.flags.isolated and sys.flags.no_site):
        return f"Python was not started isolated and without site (-IS): run the script itself, as {INTERPRETER} -IS"
    if os.path.realpath(sys.executable) != os.path.realpath(INTERPRETER):
        return f"Python is not {INTERPRETER}"
    if ".." in invoked.split(os.sep):
        return "it was reached by a path that goes back up (..)"
    path = os.sep
    for part in os.path.abspath(invoked).split(os.sep)[1:]:
        path = os.path.join(path, part)
        try:
            linked = stat.S_ISLNK(os.lstat(path).st_mode)
        except OSError:
            return f"{path} cannot be inspected"
        if linked:
            return "it was reached through a link"
    return None


def untrusted_source(repo, owner=0, root=os.sep):
    """Why repo is not a trusted, root-owned clean source archive that this may import from as root, or None. Uses
    only os, stat and sys: it runs before anything is imported. Every directory from / to repo, repo itself, and
    every directory and file under IMPORTED, must be a directory or regular file of owner's that no one else can
    write; a Git checkout is not an archive. Only tests move root, the top directory checked."""
    if os.path.lexists(os.path.join(repo, ".git")):
        return "it is a Git checkout"
    ancestors, path = [], repo
    while True:
        ancestors.append(path)
        parent = os.path.dirname(path)
        if path == root or parent == path:
            break
        path = parent
    unreadable = []
    paths = (*reversed(ancestors), *(os.path.join(folder, name) for top in IMPORTED
                                     for folder, dirs, files in os.walk(os.path.join(repo, top),
                                                                        onerror=unreadable.append)
                                     for name in ("", *dirs, *files)))
    for path in paths:
        try:
            info = os.lstat(path)
        except OSError:
            return f"{path} cannot be inspected"
        name = os.path.normpath(path)
        if stat.S_ISLNK(info.st_mode) or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
            return f"{name} is not a regular file or directory"
        if info.st_uid != owner:
            return f"{name} is not root-owned"
        if info.st_mode & 0o022:
            return f"{name} is writable by others than its owner"
    if unreadable:
        return f"{unreadable[0].filename} cannot be inspected"
    return None


def guard(invoked):
    """The archive this script was started from, once proved, or exit saying why not."""
    problem = unisolated_start(invoked)
    repo = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(invoked))))
    problem = problem or untrusted_source(repo)
    if problem:
        sys.exit(f"engineer-prepare-update: run only from a trusted, root-owned clean source archive: {problem}.")
    return repo


def main(argv=None):
    """Guard the entry point even when called rather than executed as a script."""
    repo = guard(sys.argv[0] if __name__ == "__main__" else __file__)
    import argparse
    import time

    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--yes", action="store_true")
    args = parser.parse_args(argv)

    sys.path[:0] = [os.path.join(repo, "subspace-installer/lib"), os.path.join(repo, "subspace-installer/tests")]
    from engineer_acceptance import Paths, command
    from engineer_acceptance_update import run_prepare_update

    return run_prepare_update(yes=args.yes, paths=Paths(), run=command, clock=time.monotonic)


if __name__ == "__main__":
    sys.exit(main())
