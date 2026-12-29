"""Process-owned Stargate maintenance pause for the fleet deploy executor and the deployment guard.

The supervisor holds the installation lease for this adapter's lifetime. It supplies
the installed shared gateway and every local OpenCode engine from the same roster.
The process must span the deploy. A replacement cannot inherit an old generation.

What the pause is for, and what it does not do: it keeps new work from being admitted while
components are replaced; the files themselves are protected by the installation lease.
Stargate refuses another owner's claim or write while this process's record is active, so no
cooperating writer can take or end the pause meanwhile. An account can still edit or delete its
own marker. That is not prevented, only detected: owns() then answers False, and the apply
driver asks it again (guard.fenced) before it settles, so a lost pause goes to recovery.

owns(generation), over every participant's marker (the read helper gives ours, another
owner's, or none for no active marker), answers:
- True: every marker is this process's record (runID = generation, our pid, startedAt), active;
- False: this process holds no record of that generation, or any one marker is confirmed
  missing or another owner's (lost, even if others cannot be read);
- UnreadableRoster otherwise: a marker that cannot be read and none confirmed lost (unknown);
- DrainUnknown when the record is not this process's (another pid): unknown, never inherited.
"""

from contextlib import contextmanager
import os
import subprocess

from engineer_deploy_executor import ENTRY, Owned, Pause
import fleet_checkout
import fleet_drain

READ_ERRORS = (OSError, ValueError, subprocess.SubprocessError)  # A marker read that proves nothing.


class FleetDrain:
    def __init__(self, bun, source, gateway, database, engines, active_irc):
        if not engines or gateway in engines or active_irc is None or database is None:
            raise ValueError("Missing or ambiguous gateway roster")
        self.pause = fleet_drain.MaintenanceDrain(bun, fleet_drain.drain_source(source), (gateway, *engines))
        self.database, self.engines, self.active_irc = database, tuple(engines.values()), active_irc

    def observe(self, entry):
        try:
            status = self.pause.status(entry, lambda: fleet_checkout.local_work_idle(
                self.database, self.engines, self.active_irc))
        except fleet_drain.DrainUnknown:
            raise
        except (OSError, subprocess.SubprocessError):
            raise fleet_drain.UnreadableRoster() from None  # A participant's marker could not be read.
        if status is None:
            return Pause.NONE
        return Owned(status.generation) if status.idle else Pause.PARTIAL

    def apply(self, entry):
        if not ENTRY.fullmatch(entry):
            raise ValueError("Invalid pause entry")
        self.pause.begin(entry)

    def undo(self, entry):
        self.pause.end(entry)

    def owns(self, generation):
        """Whether generation still wholly owns the pause (the module docstring): True, False, or it raises."""
        record = self.pause.record
        if record is None or record["runID"] != generation:
            return False
        if record["pid"] != os.getpid():
            raise fleet_drain.DrainUnknown("Unknown maintenance owner")
        ours, lost, unreadable = [record[key] for key in ("runID", "pid", "startedAt")], False, False
        for user in self.pause.users:
            try:
                seen = self.pause.request(user, "read")
            except READ_ERRORS:
                unreadable = True
                continue
            lost |= seen != ours
        if lost:
            return False
        if unreadable:
            raise fleet_drain.UnreadableRoster()
        return True

    @contextmanager
    def hold(self, generation):
        """True only while owns(generation) is a clear True on entry (else False, or its error); it takes no lock and
        does nothing on exit, so it can never hide an error from the block."""
        yield self.owns(generation) is True
