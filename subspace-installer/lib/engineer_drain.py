"""Process-owned Stargate maintenance pause for the fleet deploy executor.

The supervisor holds the installation lease for this adapter's lifetime. It supplies
the installed shared gateway and every local OpenCode engine from the same roster.
The process must span the deploy. A replacement cannot inherit an old generation.
"""

import json
import os
import secrets
import subprocess
import time

from engineer_deploy_executor import ENTRY, Owned, Pause
import fleet_checkout


_READ = """
const { drainState } = await import(Bun.argv[1]);
const { state, record } = drainState();
if (state === "unknown") throw new Error("Unreadable maintenance marker");
console.log(JSON.stringify(state === "active" ? [record.runID, record.pid, record.startedAt] : null));
"""


class FleetDrain:
    def __init__(self, bun, source, gateway, database, engines, active_irc):
        if not engines or gateway in engines or not active_irc or database is None:
            raise ValueError("Missing or ambiguous gateway roster")
        self.bun, self.module = bun, fleet_checkout.drain_source(source)
        self.users = (gateway, *engines)
        self.database, self.engines, self.active_irc = database, tuple(engines.values()), active_irc
        self.entry = self.record = None

    def request(self, user, action):
        read = action == "read"
        record = self.record if action != "release" else {**self.record, "phase": "completed"}
        result = subprocess.run(
            ["/usr/sbin/runuser", "-u", user, "--", str(self.bun), "-e",
             _READ if read else fleet_checkout.DRAIN, str(self.module), action],
            input=json.dumps(record), text=True, timeout=15, check=True, capture_output=True, cwd="/")
        return json.loads(result.stdout) if read else None

    def owned_by(self, entry):
        return (self.entry == entry and self.record is not None and
                self.record["pid"] == os.getpid())

    def held(self, user):
        marker = self.request(user, "read")
        return marker == [self.record[key] for key in ("runID", "pid", "startedAt")]

    def observe(self, entry):
        if not self.owned_by(entry):
            return Pause.NONE
        held = [self.held(user) for user in self.users]
        if not any(held):
            return Pause.NONE
        if not all(held):
            raise RuntimeError("Maintenance ownership changed")
        if not fleet_checkout.local_work_idle(self.database, self.engines, self.active_irc):
            if time.monotonic() >= self.deadline:
                raise RuntimeError("Fleet did not drain before its deadline")
            return Pause.PARTIAL
        if not all(self.held(user) for user in self.users):
            raise RuntimeError("Maintenance ownership changed during the idle check")
        return Owned(self.record["runID"])

    def apply(self, entry):
        if not ENTRY.fullmatch(entry):
            raise ValueError("Invalid pause entry")
        if self.record is not None:
            if self.owned_by(entry):
                return
            raise RuntimeError("The previous pause is not released")
        self.deadline = time.monotonic() + 1800
        self.entry = entry
        self.record = fleet_checkout.drain_record("engineer-" + entry + "-" + secrets.token_hex(16))
        try:
            for user in self.users:
                self.request(user, "claim")
        except Exception:
            self.undo(entry)
            raise

    def undo(self, entry):
        if not self.owned_by(entry):
            return
        failed = False
        for user in reversed(self.users):
            try:
                if self.held(user):
                    self.request(user, "release")
            except (OSError, ValueError, subprocess.SubprocessError):
                failed = True
        if failed or any(self.held(user) for user in self.users):
            raise RuntimeError("Maintenance release is not confirmed")
        self.entry = self.record = None
