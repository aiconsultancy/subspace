"""Process-owned Stargate maintenance pause for the fleet deploy executor.

The supervisor holds the installation lease for this adapter's lifetime. It supplies
the installed shared gateway and every local OpenCode engine from the same roster.
The process must span the deploy. A replacement cannot inherit an old generation.
"""

import os
import secrets
import subprocess
import time

from engineer_deploy_executor import ENTRY, Owned, Pause
import fleet_checkout


class FleetDrain:
    def __init__(self, bun, source, gateway, database, engines, active_irc):
        if not engines or gateway in engines or active_irc is None or database is None:
            raise ValueError("Missing or ambiguous gateway roster")
        self.bun, self.module = bun, fleet_checkout.drain_source(source)
        self.users = (gateway, *engines)
        self.database, self.engines, self.active_irc = database, tuple(engines.values()), active_irc
        self.entry = self.record = None
        self.deadline = 0

    def request(self, user, action):
        if action == "release":
            return fleet_checkout.drain_request(self.bun, self.module, user, "write", {**self.record, "phase": "completed"})
        return fleet_checkout.drain_request(self.bun, self.module, user, action, self.record)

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
            self.entry = self.record = None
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
        for user in self.users:
            if self.request(user, "read") is not None:
                raise RuntimeError("Maintenance already in progress")
        self.entry = entry
        self.record = fleet_checkout.drain_record("engineer-" + entry + "-" + secrets.token_hex(16))
        self.deadline = time.monotonic() + (self.record["deadlineAt"] - self.record["startedAt"]) / 1000
        try:
            for user in self.users:
                self.request(user, "claim")
        except Exception:
            self.undo(entry)
            raise

    def undo(self, entry):
        if not self.owned_by(entry):
            return
        for user in reversed(self.users):
            try:
                if self.held(user):
                    self.request(user, "release")
            except (OSError, ValueError, subprocess.SubprocessError):
                pass  # The final read distinguishes a lost reply from a failed release.
        if any(self.held(user) for user in self.users):
            raise RuntimeError("Maintenance release is not confirmed")
        self.entry = self.record = None
