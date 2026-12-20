"""An offline install.sh and its isolated runtime entry point."""

from pathlib import Path
import shutil


def installer_copy(root, etc):
    copied = root / "installer"
    shutil.copytree(Path(__file__).resolve().parents[1], copied, ignore=shutil.ignore_patterns("__pycache__"))
    entry = copied / "lib/runtime.py"
    entry.rename(entry.with_name("runtime_impl.py"))
    entry.write_text(f'''import sys
from pathlib import Path
import runtime_impl as runtime
runtime.ETC = Path({str(etc)!r})
runtime.STATE = Path({str(root / "state")!r})
runtime.SESSIONS = runtime.ETC / "sessions"
runtime.unreadable_repositories = lambda cfg: []
runtime.proxy_accounts = lambda: []
def unexpected_fetch(*args):
    raise AssertionError("installer tried to fetch instead of using the handoff")
runtime.stargate_source_tools.stage_stargate = unexpected_fetch
runtime.main(sys.argv[1:])
''')
    return copied
