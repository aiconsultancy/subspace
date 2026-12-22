"""Process-owned Stargate maintenance pause for the fleet deploy executor.

The supervisor holds the installation lease for this adapter's lifetime. It supplies
the installed shared gateway and every local OpenCode engine from the same roster.
The process must span the deploy. A replacement cannot inherit an old generation.
"""

import os
import secrets
import time

from engineer_deploy_executor import ENTRY, Owned, Pause
import fleet_checkout


class FleetDrain:
    def __init__(self, bun, source, gateway, database, engines, active_irc):
        if not engines or gateway in engines or active_irc is None or database is None:
            raise ValueError("Missing or ambiguous gateway roster")
        self.pause = fleet_checkout.MaintenanceDrain(bun, fleet_checkout.drain_source(source), (gateway, *engines))
        self.database, self.engines, self.active_irc = database, tuple(engines.values()), active_irc
        self.entry = None
        self.deadline = 0
        self.drained = False

    def owned_by(self, entry):
        return (self.entry == entry and self.pause.record is not None and
                self.pause.record["pid"] == os.getpid())

    def observe(self, entry):
        if self.entry != entry or self.pause.record is None:
            return Pause.NONE
        if not self.owned_by(entry):
            raise RuntimeError("Unknown maintenance owner")
        held = [self.pause.held(user) for user in self.pause.users]
        if not any(held):
            self.entry = self.pause.record = None
            return Pause.NONE
        if not all(held):
            raise RuntimeError("Maintenance ownership changed")
        idle = fleet_checkout.local_work_idle(self.database, self.engines, self.active_irc)
        if not all(self.pause.held(user) for user in self.pause.users):
            raise RuntimeError("Maintenance ownership changed during the idle check")
        if not self.drained and time.monotonic() >= self.deadline:
            raise RuntimeError("Fleet did not drain before its deadline")
        if not idle:
            return Pause.PARTIAL
        self.drained = True
        return Owned(self.pause.record["runID"])

    def apply(self, entry):
        if not ENTRY.fullmatch(entry):
            raise ValueError("Invalid pause entry")
        if self.pause.record is not None:
            if self.owned_by(entry):
                return
            raise RuntimeError("The previous pause is not released")
        self.entry = entry
        self.drained = False
        self.deadline = 0
        start = time.monotonic()
        self.pause.claim("engineer-" + entry + "-" + secrets.token_hex(16))
        record = self.pause.record
        self.deadline = start + (record["deadlineAt"] - record["startedAt"]) / 1000

    def undo(self, entry):
        if self.owned_by(entry):
            self.pause.release("completed" if self.drained else "aborted")
            self.entry = None
