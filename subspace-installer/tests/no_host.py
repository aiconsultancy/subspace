"""Diagnose some installer test dependencies on an installed fleet. Reject selected Python audit events whose
first argument is an absolute path under DENIED, simulate a missing passwd entry for the current UID, and make
HOME unusable. Python children that load sitecustomize from PYTHONPATH inherit these checks, even through a shell.

    python3 -B tests/no_host.py tests/policy_test.py [unittest arguments]

Each refusal is logged to NO_HOST_LOG (stderr by default). Passing means no refusal was recorded, not that no host
state was accessed. Relative or descriptor-based accesses, metadata probes, other account or group lookups, Python
children started without this sitecustomize (for example -I, -E or -S), and non-Python children are not covered.
"""

import os
import pwd
import runpy
import subprocess
import sys
import tempfile
import traceback

REPO = os.path.realpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
DENIED = ("/etc/subspace-fleet", "/etc/subspace-", "/var/lib/subspace-fleet", "/opt/subspace-fleet", "/run",
          "/var/run", "/etc/sudoers", "/root", "/home", "/var/log")
EVENTS = ("open", "os.listdir", "os.scandir", "os.mkdir", "os.chmod", "os.chown", "os.remove", "os.rename",
          "os.symlink", "os.link", "shutil.rmtree")
ACTIVE = "SUBSPACE_NO_HOST"
SITE = 'import sys\nsys.path.insert(0, {tests!r})\nimport no_host\nno_host.install()\n'


def denied(path):
    """Whether path is the host's fleet installation, outside this repository."""
    try:
        path = os.fsdecode(path)
    except TypeError:
        return False
    if not isinstance(path, str) or not path.startswith("/"):
        return False
    real = os.path.normpath(path)
    if real == REPO or real.startswith(REPO + "/"):
        return False
    return any(real == root or real.startswith(root.rstrip("/") + "/") or (root.endswith("-") and real.startswith(root))
               for root in DENIED)


def _hook(event, args):
    if event in EVENTS and args and not isinstance(args[0], int) and denied(args[0]):
        path = os.fsdecode(args[0])
        tests = [f"{os.path.basename(frame.f_code.co_filename)}:{line} {frame.f_code.co_name}"
                 for frame, line in traceback.walk_stack(sys._getframe(1))
                 if "/tests/" in os.path.abspath(frame.f_code.co_filename)
                 and frame.f_code.co_name.startswith(("test", "setUp"))]
        destination = os.environ.get("NO_HOST_LOG", "/dev/stderr")
        with open("/dev/stderr" if denied(destination) else destination, "a") as log:
            log.write(f"NO-HOST {event} {path} | {tests[0] if tests else '?'} | pid {os.getpid()}\n")
        raise PermissionError(13, "Permission denied (no host)", path)


def install():
    """Install the diagnostic checks and propagate their environment to Python children."""
    if getattr(install, "done", False):
        return
    install.done = True
    real_getpwuid = pwd.getpwuid

    def getpwuid(uid):
        if uid == os.getuid():
            raise KeyError(f"getpwuid(): uid not found: {uid}")
        return real_getpwuid(uid)

    pwd.getpwuid = getpwuid
    os.environ["HOME"] = "/nonexistent"
    real_init = subprocess.Popen.__init__

    def init(self, args, *positional, env=None, **options):
        if env is not None:
            env = {**env, **{name: os.environ[name] for name in (ACTIVE, "PYTHONPATH", "NO_HOST_LOG")
                             if name in os.environ}}
        real_init(self, args, *positional, env=env, **options)

    subprocess.Popen.__init__ = init
    sys.addaudithook(_hook)


def main(argv):
    site = tempfile.mkdtemp(prefix="no-host-")
    with open(os.path.join(site, "sitecustomize.py"), "w") as stream:
        stream.write(SITE.format(tests=os.path.dirname(os.path.abspath(__file__))))
    os.environ[ACTIVE] = "1"
    os.environ["PYTHONPATH"] = os.pathsep.join(filter(None, (site, os.environ.get("PYTHONPATH"))))
    install()
    script, sys.argv = argv[0], argv
    sys.path.insert(0, os.path.dirname(os.path.abspath(script)))
    runpy.run_path(script, run_name="__main__")


if __name__ == "__main__":
    main(sys.argv[1:])
