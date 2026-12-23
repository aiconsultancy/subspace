"""Translate one guarded deploy handoff into the pinned API's retirement commands.

The installation controller owns the lock, not the CLI. Its bind(handoff, intent)
context must pin the live database and recovery point through command completion,
checking the lease and pause (lease alone for restore) before yielding on writes.
It yields the database generation digest and a checked runner for the trusted
service-identities.ts, never the incoming or rollback image. The runner must
return bounded stdout bytes on success and raise on failure. No shell is used.
"""

from dataclasses import dataclass
import json
import re
from collections.abc import Callable, Mapping
from typing import ContextManager

from engineer_deploy_apply import Handoff, Prior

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


def binding(handoff, generation):
    if type(generation) is not str or not re.fullmatch("[0-9a-f]{64}", generation):
        raise ValueError("Missing database generation")
    return digest([generation, handoff.entry, handoff.recovery])


@dataclass(frozen=True)
class RetirementCLI(Identities):
    handoff: Handoff
    bind: Callable[[Handoff, Retire | None], ContextManager[tuple[str, Callable[..., bytes]]]]
    compatible: Callable[[Handoff, Mapping[str, str | Prior]], bool]
    restore: bool = False

    def needed(self, handoff, revisions):
        if handoff != self.handoff or not revisions or set(revisions) != set(handoff.components):
            raise ValueError("Wrong deployment")
        if self.restore and dict(revisions) != dict(handoff.previous):
            raise ValueError("Wrong restore revisions")
        return self.compatible(handoff, revisions) is not True

    def observe(self, handoff):
        if handoff != self.handoff:
            raise ValueError("Wrong deployment")
        with self.bind(handoff, None) as (generation, run):
            return state(binding(handoff, generation), run("retirement-status"))

    def disable(self, retire: Retire):
        expected = None if self.restore else self.handoff.generation
        if (not receipt(retire.id) or retire.previous is not None and not receipt(retire.previous)
                or not retire.lease or retire.generation != expected):
            raise ValueError("Invalid retirement intent")
        with self.bind(self.handoff, retire) as (generation, run):
            current = binding(self.handoff, generation)
            if current != retire.binding:
                raise ValueError("Database or recovery point changed")
            result = state(current, run("retire", retire.id, retire.previous or "-"))
            if not result.off or result.receipt != retire.id:
                raise ValueError("Retirement not confirmed")
