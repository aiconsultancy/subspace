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
from collections.abc import Callable, Mapping
from contextlib import AbstractContextManager, contextmanager
from typing import NamedTuple, Protocol

from engineer_deploy_apply import DIGEST, RECEIPT, DeploymentRevision, Handoff, Prior, plain
from engineer_plans import digest
from engineer_retirement import Identities, IdentityState, Retire, Revisions


class Run(Protocol):
    def __call__(self, *args: str) -> bytes: ...


class Pinned(NamedTuple):
    generation: str
    recovery: str
    run: Run


def guarded_binding(guard, pin):
    """Adapt an installation's exclusive pin(handoff) context to RetirementCLI.bind.

    The pin provider must exclude database rebind, service grants and recovery
    changes until exit. Acquire in order after the installation locks and
    any pause hold. Never re-enter the guard from the provider.
    One pin per guarded section covers all observations,
    retirement, replacement and journal settlement. Only the guard releases it.
    """
    @contextmanager
    def bind(handoff, intent):
        section = guard.section()
        pause = section.generation
        if (pause is not None and pause != handoff.generation
                or intent is not None and (intent.handoff != handoff or intent.generation != pause
                                           or intent.lease != section.lease)):
            raise ValueError("Retirement ownership changed")
        pinned = section.retain(pin, handoff)
        if guard.section() is not section:
            raise ValueError("Retirement ownership changed")
        if type(pinned) is not Pinned or not callable(pinned.run):
            raise ValueError("Invalid retirement provider")
        def run(*args):
            if not active or guard.section() is not section:
                raise RuntimeError("Retirement command outside binding")
            return pinned.run(*args)

        active = True
        try:
            yield Pinned(pinned.generation, pinned.recovery, run)
        finally:
            active = False

    return bind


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
            or data["receipt"] is not None and not plain(data["receipt"], RECEIPT)):
        raise ValueError("Inconsistent retirement reply")
    return IdentityState(binding, data["enabled"], data["active"], data["activeKeys"], data["receipt"])


def binding(handoff, generation, recovery):
    if not plain(generation, DIGEST) or not plain(recovery, DIGEST):
        raise ValueError("Missing database generation or recovery digest")
    return digest([generation, handoff.entry, handoff.recovery, recovery])


@dataclass(frozen=True)
class RetirementCLI(Identities):
    bind: Callable[[Handoff, Retire | None], AbstractContextManager[tuple[str, str, Run]]]
    compatible: Callable[[DeploymentRevision | None, Mapping[str, str | Prior]], bool]

    def needed(self, handoff, revisions: Revisions):
        return self.compatible(revisions.deployment, revisions.pins) is not True

    def observe(self, handoff):
        with self.bind(handoff, None) as (generation, recovery, run):
            return state(binding(handoff, generation, recovery), run("retirement-status"))

    def disable(self, retire: Retire):
        if (not plain(retire.id, RECEIPT) or retire.previous is not None and not plain(retire.previous, RECEIPT)
                or not retire.lease or retire.generation is not None and retire.generation != retire.handoff.generation):
            raise ValueError("Invalid retirement intent")
        with self.bind(retire.handoff, retire) as (generation, recovery, run):
            current = binding(retire.handoff, generation, recovery)
            if current != retire.binding:
                raise ValueError("Database or recovery point changed")
            result = state(current, run("retire", retire.id, retire.previous or "-"))
            if not result.off or result.receipt != retire.id:
                raise ValueError("Retirement not confirmed")
