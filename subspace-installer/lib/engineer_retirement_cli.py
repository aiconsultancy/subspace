"""Translate one guarded deploy handoff into the pinned API's retirement commands.

The installation controller owns the lock, not the CLI. Its bind(handoff, intent)
context must pin the live database and recovery point through command completion,
checking the lease and pause (lease alone for restore) before yielding on writes.
The generation identifies a database incarnation, stable across ordinary writes.
The controller must exclude rebind, restore and owner changes until the command
settles. A one-time preflight check cannot provide this guarantee. It yields the
database generation and recovery content digests and a checked runner for the trusted
service-identities.ts, never the incoming or rollback image. The runner must
return bounded stdout bytes on success and raise on failure. It must not invoke a shell.
"""

from dataclasses import dataclass
import json
import re
from collections.abc import Callable, Mapping
from contextlib import AbstractContextManager

from engineer_deploy_apply import DeploymentRevision, Handoff, Prior
from engineer_plans import digest
from engineer_retirement import Identities, IdentityState, Retire


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate retirement field")
    return result


def state(binding, output):
    if type(output) is not bytes or len(output) > 1024:
        raise ValueError("Missing or oversized retirement reply")
    try:
        data = json.loads(output.decode("utf-8"), object_pairs_hook=unique)
    except (ValueError, RecursionError):
        raise ValueError("Invalid retirement reply") from None
    if (type(data) is not dict
            or set(data) != {"available", "enabled", "identities", "active", "activeKeys", "receipt"}
            or data["available"] is not True or type(data["enabled"]) is not bool
            or any(type(data[k]) is not int or data[k] < 0 for k in ("active", "activeKeys", "identities"))
            or data["active"] > data["identities"]
            or data["receipt"] is not None and not receipt(data["receipt"])):
        raise ValueError("Inconsistent retirement reply")
    return IdentityState(binding, data["enabled"], data["active"], data["activeKeys"], data["receipt"])


def receipt(value):
    return type(value) is str and re.fullmatch("[0-9a-f]{32}", value) is not None


def binding(handoff, generation, recovery):
    if type(generation) is not str or not re.fullmatch("[0-9a-f]{64}", generation):
        raise ValueError("Missing database generation")
    if type(recovery) is not str or not re.fullmatch("[0-9a-f]{64}", recovery):
        raise ValueError("Missing recovery digest")
    return digest([generation, handoff.entry, handoff.recovery, recovery])


@dataclass(frozen=True)
class RetirementCLI(Identities):
    handoff: Handoff
    bind: Callable[[Handoff, Retire | None], AbstractContextManager[tuple[str, str, Callable[..., bytes]]]]
    compatible: Callable[[DeploymentRevision | None, Mapping[str, str | Prior]], bool]
    restore: bool = False

    def needed(self, handoff, revisions):
        if handoff != self.handoff or not revisions or set(revisions) != set(handoff.components):
            raise ValueError("Wrong deployment")
        if self.restore and dict(revisions) != dict(handoff.previous):
            raise ValueError("Wrong restore revisions")
        selected = handoff.deployment if self.restore else handoff.desired_deployment
        return self.compatible(selected, revisions) is not True

    def observe(self, handoff):
        if handoff != self.handoff:
            raise ValueError("Wrong deployment")
        with self.bind(handoff, None) as (generation, recovery, run):
            return state(binding(handoff, generation, recovery), run("retirement-status"))

    def disable(self, retire: Retire):
        expected = None if self.restore else self.handoff.generation
        if (not receipt(retire.id) or retire.previous is not None and not receipt(retire.previous)
                or not retire.lease or retire.generation != expected):
            raise ValueError("Invalid retirement intent")
        with self.bind(self.handoff, retire) as (generation, recovery, run):
            current = binding(self.handoff, generation, recovery)
            if current != retire.binding:
                raise ValueError("Database or recovery point changed")
            result = state(current, run("retire", retire.id, retire.previous or "-"))
            if not result.off or result.receipt != retire.id:
                raise ValueError("Retirement not confirmed")
