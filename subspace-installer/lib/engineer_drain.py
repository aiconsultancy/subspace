"""Process-owned Stargate maintenance pause for the fleet deploy executor.

The supervisor holds the installation lease for this adapter's lifetime. It supplies
the installed shared gateway and every local OpenCode engine from the same roster.
The process must span the deploy. A replacement cannot inherit an old generation.
"""

from engineer_deploy_executor import ENTRY, Owned, Pause
import fleet_checkout
import fleet_drain


class FleetDrain:
    def __init__(self, bun, source, gateway, database, engines, active_irc):
        if not engines or gateway in engines or active_irc is None or database is None:
            raise ValueError("Missing or ambiguous gateway roster")
        self.pause = fleet_drain.MaintenanceDrain(bun, fleet_drain.drain_source(source), (gateway, *engines))
        self.database, self.engines, self.active_irc = database, tuple(engines.values()), active_irc

    def observe(self, entry):
        status = self.pause.status(entry, lambda: fleet_checkout.local_work_idle(
            self.database, self.engines, self.active_irc))
        if status is None:
            return Pause.NONE
        return Owned(status.generation) if status.idle else Pause.PARTIAL

    def apply(self, entry):
        if not ENTRY.fullmatch(entry):
            raise ValueError("Invalid pause entry")
        self.pause.begin(entry)

    def undo(self, entry):
        self.pause.end(entry)
