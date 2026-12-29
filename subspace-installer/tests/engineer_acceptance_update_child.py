"""Fixed commands for the disposable update fixture's systemd units."""

from contextlib import closing
import json
import os
from pathlib import Path
import secrets
import sqlite3
import subprocess
import sys
import time

TESTS = Path(__file__).resolve().parent
LIB = TESTS.parent / "lib"
sys.path.insert(0, str(LIB))

from engineer_install import UPDATE_START_TIMEOUT  # noqa: E402
from engineer_plans import PlanStore, StepState  # noqa: E402
from engineer_updates import Baseline, Steps, check as check_plan, done  # noqa: E402

def phase(scratch):
    # This file is written by a different transient process from the planner test.
    (scratch / "phase-device").write_text(str(scratch.stat().st_dev))
    (scratch / "survey.json").write_text(json.dumps({"at": int(time.time())}))


def timeout_plan(scratch, *, pause=None):
    """Use the real planner and journal with one intentionally interrupted fixture step."""
    scope = "fixture-timeout"
    repo = "https://example.test/fixture.git"
    base = {"components": {"subspace": {"repository": repo, "commit": "1" * 40}}}
    target = {"subspace": {"repository": repo, "commit": "2" * 40}}
    with closing(sqlite3.connect(scratch / "timeout.sqlite3")) as db:
        plans = PlanStore(db)
        prior = plans.active(scope)
        if pause is None and (prior is None or plans.step(prior.id, "effective").state is not StepState.RUNNING):
            return False

        def effective(*_):
            if pause is not None:
                pause()
                raise RuntimeError("The timeout fixture unexpectedly returned from its pause")
            return done()

        steps = Steps(lambda _: target, lambda *_: {}, effective, lambda _: done())
        outcome = check_plan(db, steps, scope=scope, baseline=Baseline.fixed(base), state_dir=scratch)
        if prior is None or outcome != {"plan": prior.id, "state": "ready"}:
            return False
        settled = plans.step(prior.id, "effective")
        return settled.state is StepState.DONE and settled.attempts == 2


def check(scratch, admin, requester, outsider, *, state=None):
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
    at = json.loads(survey_path.read_text()).get("at")
    fresh = type(at) is int and int(time.time()) - 30 <= at <= int(time.time())
    # The fixture acceptance tests create local Git remotes, exercise the fake Decisions server and prove
    # restart/retry behaviour. No live fleet config, Bun installation or external provider is used by this run.
    checked = subprocess.run((sys.executable, "-B", str(TESTS / "engineer_update_acceptance_test.py")),
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             env={**os.environ, "TMPDIR": str(scratch)}, timeout=70, check=False).returncode == 0
    result = {"plannerTestsPassed": checked, "sharedDevice": shared, "freshSurvey": fresh}
    if state is not None:
        result["timeoutRecovered"] = timeout_plan(state)
    (scratch / "result.json").write_text(json.dumps(result))
    return int(not all(result.values()))


def main(argv):
    mode, raw, *names = argv
    path = Path(raw)
    if mode == "phase":
        phase(path)
        return 0
    if mode == "read-export":
        return int(os.geteuid() in (0, int(names[0])) or (path / "fixture.txt").read_text() != "synthetic deployment export\n")
    if mode == "deny-export":
        try:
            list(path.iterdir())
        except PermissionError:
            return 0
        return 1
    if mode == "check":
        if raw != "--config" or len(names) != 1:
            return 2
        config = json.loads(Path(names[0]).read_text())
        scratch = Path(config["scratch"])
        state = Path(config["state"])
        if config.get("hangOnce"):
            (scratch / "discard-on-timeout").touch()
            timeout_plan(state, pause=lambda: time.sleep(UPDATE_START_TIMEOUT + 60))
            return 2
        return check(scratch, *config["requestUsers"], state=state)
    if mode == "request":
        import engineer_requests

        reply, _ = engineer_requests.exchange({"op": "update-check"}, path=path)
        print(reply.value)
        return 0
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
