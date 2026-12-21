"""How Engineers on different fleets share a rollout (SUB-DOC-11 §2), as an interface the coordinator depends on.

Three kinds of document travel between fleets, each with one writer:

    the rollout document of a scope    written by the lease holder alone (engineer_rollout_coordinator.py)
    a fleet's published status         written by that fleet alone
    a scope's controls                 written from an operator's request, read here only

Every read returns the document and an opaque version. A write names the version it read and is a compare-and-swap:
it returns False, writing nothing, when the document has moved on since, and the writer reads again and decides
again. None as a version means the document is absent. Documents are JSON-shaped dicts. The Git branch transport is
one implementation, still to come; this module holds no transport. Standard library only.
"""

from collections import namedtuple
from typing import Protocol

# A document as read, None when absent, and the version a write must name.
Read = namedtuple("Read", "document version")
ABSENT = Read(None, None)


class Exchange(Protocol):
    def authorise_turn(self, scope: str, document: dict) -> bool:
        """At admission read controls and rollout at one uncached exchange revision.
        True only if the rollout still equals document and no defer applies."""

    def read_rollout(self, scope: str) -> Read:
        """The scope's rollout document, its lease included."""

    def write_rollout(self, scope: str, document: dict, version) -> bool:
        """Replace the scope's rollout document if it is still at version."""

    def read_status(self, fleet: str) -> Read:
        """What fleet last published."""

    def write_status(self, fleet: str, status: dict, version) -> bool:
        """Replace fleet's published status if it is still at version."""

    def read_controls(self, scope: str) -> Read:
        """The operator's controls for the scope, such as {"defer": true}."""
