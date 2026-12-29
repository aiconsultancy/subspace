"""The no-host harness (no_host.py) itself: it denies the host's installation to the test process and to its Python
children, and leaves this repository readable."""

from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
PROBE = """
import os, pwd, subprocess, sys
def refused(path):
    try:
        open(path)
    except PermissionError as error:
        return "no host" in str(error)
    except OSError:
        return False
    return False
print("process", refused("/etc/subspace-fleet/fleet.json"))
child = "import sys\\ntry:\\n    open('/opt/subspace-fleet/lib/runtime.py')\\nexcept PermissionError as error:\\n" \\
        "    print('no host' in str(error))\\nexcept OSError:\\n    print(False)\\n"
print("child", subprocess.run([sys.executable, "-B", "-c", child], capture_output=True, text=True,
                              env={"PATH": "/usr/bin:/bin"}).stdout.strip())
print("isolated", subprocess.run([sys.executable, "-I", "-c", "import sys; print('no_host' in sys.modules)"],
                                 capture_output=True, text=True).stdout.strip())
try:
    pwd.getpwuid(os.getuid())
    print("passwd", False)
except KeyError:
    print("passwd", True)
print("repository", open(sys.argv[1]).read(1) != "")
"""


class NoHostTest(unittest.TestCase):
    def test_the_host_is_denied_in_process_and_to_python_children(self):
        with tempfile.TemporaryDirectory() as directory:
            probe = Path(directory) / "probe.py"
            probe.write_text(PROBE)
            log = Path(directory) / "log"
            result = subprocess.run([sys.executable, "-B", str(HERE / "no_host.py"), str(probe), __file__],
                                    capture_output=True, text=True, env={"PATH": "/usr/bin:/bin",
                                                                         "NO_HOST_LOG": str(log)})
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.split("\n"), ["process True", "child True", "isolated False",
                                                         "passwd True", "repository True", ""])
            self.assertIn("NO-HOST open /etc/subspace-fleet/fleet.json", log.read_text())
            self.assertIn("NO-HOST open /opt/subspace-fleet/lib/runtime.py", log.read_text())


if __name__ == "__main__":
    unittest.main()
