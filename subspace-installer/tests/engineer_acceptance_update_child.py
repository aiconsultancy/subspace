"""Fixed commands for the disposable update fixture's systemd units."""

import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time

TESTS = Path(__file__).resolve().parent
LIB = TESTS.parent / "lib"
sys.path.insert(0, str(LIB))

from engineer_survey import wait_for_survey  # noqa: E402
from engineer_update_entry import ready  # noqa: E402


def phase(scratch):
    # This file is written by a different transient process from the planner test.
    (scratch / "phase-device").write_text(str(scratch.stat().st_dev))
    (scratch / "survey.json").write_text(json.dumps({"at": int(time.time())}))


def check(scratch, admin, requester, outsider):
    if len({admin, requester, outsider}) != 3:
        return 1
    fixture = scratch / "inputs"
    fixture.mkdir(mode=0o700)
    for name, value in (("fleet.json", {"slug": "fixture", "engineer": {"enabled": True,
                          "requestUsers": [requester, admin]}}), ("secrets.json", {"fixture-key": secrets.token_hex(16)})):
        fd = os.open(fixture / name, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "w") as file:
            json.dump(value, file)
    device = str(scratch.stat().st_dev)
    shared = all((scratch / name).read_text() == device for name in ("phase-device", "host-device"))
    survey_path = scratch / "survey.json"
    fresh = wait_for_survey(scratch, int(time.time()) - 30, read=lambda _: json.loads(survey_path.read_text()))
    # The fixture acceptance tests create local Git remotes, exercise the fake Decisions server and prove
    # restart/retry behaviour. No live fleet config, Bun installation or external provider is used by this run.
    checked = subprocess.run((sys.executable, "-B", str(TESTS / "engineer_update_acceptance_test.py")),
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             timeout=70, check=False).returncode == 0
    result = {"plannerTestsPassed": checked, "sharedDevice": shared, "freshSurvey": fresh is not None}
    (scratch / "result.json").write_text(json.dumps(result))
    return int(not all(result.values()))


def main(argv):
    mode, raw, *names = argv
    path = Path(raw)
    if mode == "gate":
        return int(not ready(path))
    if mode == "phase":
        phase(path)
        return 0
    if mode == "check":
        return check(path, *names)
    if mode == "hang":
        time.sleep(60)
        return 2
    if mode == "request":
        import engineer_requests

        reply, _ = engineer_requests.exchange({"op": "update-check"}, path=path)
        print(reply.value)
        return 0
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
