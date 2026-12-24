"""One Stargate maintenance generation for every participant in a local fleet."""

import json
import os
import pwd
import secrets
import subprocess
import time
from typing import NamedTuple

from fleet_validate import Invalid


class Status(NamedTuple):
    generation: str
    idle: bool


READ_LIMIT = 4096  # bytes of the read helper's output: one marker identity, or null


class DrainUnknown(Invalid):
    """Whether this process owns the pause cannot be established now. Fixed text only: never an account, path or
    output."""


class UnreadableRoster(DrainUnknown):
    def __init__(self):
        super().__init__("A maintenance participant's marker cannot be read")


class ExpiredDrain(DrainUnknown):
    def __init__(self):
        super().__init__("Fleet did not drain before its deadline")


class IncompleteDrain(DrainUnknown):
    """A claim or release that only some participants show: held of them still hold this generation."""

    def __init__(self, held):
        super().__init__(f"Maintenance is incomplete: {held} participants still hold it")
        self.held = held


def marker(text):
    """The read helper's answer: exactly one JSON value, null or [runID, pid, startedAt], at most READ_LIMIT bytes;
    anything else is UnreadableRoster."""
    if not isinstance(text, str) or len(text.encode()) > READ_LIMIT:
        raise UnreadableRoster()
    try:
        value = json.loads(text)
    except ValueError:
        raise UnreadableRoster() from None
    if value is None or (type(value) is list and len(value) == 3 and type(value[0]) is str
                         and 1 <= len(value[0]) <= 100 and all(type(item) is int and item > 0 for item in value[1:])):
        return value
    raise UnreadableRoster()


_DRAIN = """
const [source, action] = Bun.argv.slice(1);
const api = await import(source);
if (action === "read") {
    // Stargate #74 introduced drainState alongside claim and write.
    if (typeof api.drainState !== "function") process.exit(78);
    const { state, record } = api.drainState();
    if (state === "unknown") throw new Error("Unreadable maintenance marker");
    console.log(JSON.stringify(state === "active" ? [record.runID, record.pid, record.startedAt] : null));
} else {
    const record = JSON.parse(await Bun.stdin.text());
    if (action === "claim") await api.claimMaintenanceDrain(record);
    else if (action === "write") await api.writeMaintenanceDrain(record);
    else throw new Error("Invalid maintenance action");
}
"""


def drain_request(bun, source, user, action, record):
    """Run Bun directly so timeout kills and reaps the actual marker writer before rollback."""
    if not os.path.isabs(bun):
        raise Invalid("Maintenance requires the installed Bun path.")
    try:
        account = pwd.getpwnam(user)
        groups = os.getgrouplist(user, account.pw_gid)
    except KeyError as error:
        raise Invalid("Maintenance participant unavailable") from error
    if not account.pw_uid or not account.pw_gid:
        raise Invalid("A maintenance participant must be a service account.")
    result = subprocess.run(
        [str(bun), "-e", _DRAIN, str(source), action], user=account.pw_uid, group=account.pw_gid,
        extra_groups=groups, cwd="/",
        env={"HOME": account.pw_dir, "USER": user, "LOGNAME": user, "PATH": "/usr/bin:/bin"},
        input=json.dumps(record), text=True, timeout=15, capture_output=True)
    if result.returncode == 78:
        raise Invalid("The installed Stargate does not expose maintenance state.")
    result.check_returncode()
    return marker(result.stdout) if action == "read" else None


def drain_source(stargate):
    paths = ("src/automation/maintenance/maintenance-drain.ts", "src/maintenance/maintenance-drain.ts")
    source = next((stargate / path for path in paths if (stargate / path).is_file()), None)
    if source is None:
        raise Invalid("The installed Stargate does not support a fleet checkout maintenance drain.")
    return source


def drain_record(run_id):
    now = int(time.time() * 1000)
    return {
        "schema": "stargate.maintenance.drain.v1",
        "runID": run_id,
        "pid": os.getpid(),
        "job": "operator-update",
        "services": ["gateway", "opencode"],
        "startedAt": now,
        "deadlineAt": now + 1_800_000,
        "phase": "draining",
    }


class MaintenanceDrain:
    """One process-owned generation across the gateway and officer homes."""

    def __init__(self, bun, source, users):
        self.bun, self.source, self.users = bun, source, tuple(users)
        self.record = None
        self.entry = None
        self.drained = False
        self.confirmed = False
        self.deadline = 0

    def request(self, user, action, phase="draining"):
        record = {**self.record, "phase": phase} if self.record else None
        return drain_request(self.bun, self.source, user, action, record)

    def held(self, user):
        return self.request(user, "read") == [self.record[key] for key in ("runID", "pid", "startedAt")]

    def owned_by(self, entry):
        return self.record is not None and self.entry == entry and self.record["pid"] == os.getpid()

    def begin(self, entry):
        if self.owned_by(entry) and self.confirmed:
            return
        self.claim("engineer-" + entry + "-" + secrets.token_hex(16), entry)

    def status(self, entry, check_idle) -> Status | None:
        if self.record is None or entry != self.entry:
            return None
        if not self.owned_by(entry):
            raise Invalid("Unknown maintenance owner")
        held = [self.held(user) for user in self.users]
        if not any(held):
            self.record = None
            return None
        if not self.confirmed or not all(held):
            raise IncompleteDrain(sum(held))
        idle = check_idle()
        after = [self.held(user) for user in self.users]
        if not all(after):
            raise IncompleteDrain(sum(after))  # Ownership changed during the idle check.
        if not self.drained and time.monotonic() >= self.deadline:
            raise ExpiredDrain()
        self.drained |= idle
        return Status(self.record["runID"], idle)

    def end(self, entry):
        if self.owned_by(entry):
            self.release("completed" if self.drained else "aborted")

    def claim(self, run_id, entry=None):
        # Checkout relies on Stargate's locked claim to repair malformed markers.
        # An unattended deploy additionally requires a readable initial roster.
        if self.record is not None or (entry is not None and
                                       any(self.request(user, "read") is not None for user in self.users)):
            raise Invalid("Maintenance already in progress")
        self.entry = entry
        self.confirmed = self.drained = False
        self.record = drain_record(run_id)
        self.deadline = time.monotonic() + (self.record["deadlineAt"] - self.record["startedAt"]) / 1000
        try:
            for user in self.users:
                self.request(user, "claim")
            if not all(self.held(user) for user in self.users):
                raise Invalid("Maintenance claim is not confirmed")
            self.confirmed = True
        except BaseException:
            self.release("aborted")
            raise

    def release(self, phase):
        if self.record is None:
            return
        if self.record["pid"] != os.getpid():
            raise Invalid("Maintenance belongs to another process")
        for user in reversed(self.users):
            try:
                if self.held(user):
                    self.request(user, "write", phase)
            except (OSError, ValueError, subprocess.SubprocessError):
                pass  # Only the final read can distinguish a lost reply from a failed release.
        if held := sum(self.held(user) for user in self.users):
            raise IncompleteDrain(held)  # The release is not confirmed.
        self.record = None
