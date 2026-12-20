"""Own the acceptance unit through terminal state, independently of the Engineer's repair ladder."""

from contextlib import contextmanager
import subprocess
from uuid import uuid4

import engineer
from engineer_reapplier import launch_argv
import engineer_model as model
from engineer_evidence import defer_interrupts


def flags(output):
    return dict(line.split("=", 1) for line in (output or "").splitlines() if "=" in line)


class OwnedReapply:
    def __init__(self, fleet, evidence, clock, sleep):
        self.fleet, self.evidence, self.clock, self.sleep = fleet, evidence, clock, sleep
        self.unit = f"{model.REAPPLY}-{uuid4().int}-0.service"

    def status(self, deadline):
        result = self.evidence.run(engineer.SYSTEMCTL, "show",
                                   "--property=LoadState,ActiveState,SubState,Job,Result,ExecMainCode,ExecMainStatus",
                                   "--", self.unit, capture=True, timeout=8)
        info = flags(result.stdout)
        if info.get("Job") not in {"", "0", None}:
            return None
        if info.get("LoadState") == "not-found" and self.clock() >= deadline:
            return model.Repair(model.RepairStatus.FAILED, "installer job was not admitted")
        if result.returncode or info.get("LoadState") != "loaded":
            return None
        if info.get("ActiveState") not in {"inactive", "failed"} and info.get("SubState") != "exited":
            return None
        if info.get("Result") == "success" and info.get("ExecMainStatus") == "0":
            return model.Repair(model.RepairStatus.APPLIED)
        if info.get("Result") == "exit-code" and info.get("ExecMainCode") in {"1", "exited"}:
            status = info.get("ExecMainStatus", "")
            if status == "75":
                return model.Repair(model.RepairStatus.BUSY)
            if status.isdecimal() and (detail := getattr(model, "ERRORS", {}).get(int(status))):
                return model.Repair(model.RepairStatus.FAILED, detail)
        return model.Repair(model.RepairStatus.FAILED, "installer reapply did not complete")

    def terminal(self, deadline):
        while True:
            try:
                if (repair := self.status(deadline)) is not None:
                    return repair
            except (OSError, subprocess.TimeoutExpired):
                pass  # Unknown is not terminal. Keep the acceptance lock until systemd can answer.
            self.sleep(1)

    @contextmanager
    def retain_until_terminal(self, deadline):
        completed = False
        try:
            def finish():
                nonlocal completed
                repair = self.terminal(deadline)
                completed = True
                return repair

            yield finish
        finally:
            with defer_interrupts():
                if not completed:
                    self.terminal(deadline)
                self.evidence.run(engineer.SYSTEMCTL, "stop", "--", self.unit, timeout=8)
                self.evidence.run(engineer.SYSTEMCTL, "reset-failed", "--", self.unit, timeout=8)

    def apply(self):
        # A failed systemd-run call may still have queued work. Arm cleanup before submitting it.
        with self.retain_until_terminal(self.clock() + 60) as finish:
            with defer_interrupts():
                self.evidence.run(*launch_argv(self.unit), timeout=30)
            return finish()
