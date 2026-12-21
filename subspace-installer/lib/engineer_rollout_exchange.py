"""How Engineers on different fleets share a rollout (SUB-DOC-11 §2), as an interface the coordinator depends on.

Three kinds of document travel between fleets, each with one writer:

    the rollout document of a scope    written by the lease holder alone (engineer_rollout_coordinator.py)
    a fleet's published status         written by that fleet alone
    a scope's controls                 written from an operator's request, read here only

Every read returns the document and an opaque version. A write names the version it read and is a compare-and-swap:
it returns False, writing nothing, when the document has moved on since, and the writer reads again and decides
again. None as a version means nothing has been written yet. Documents are JSON-shaped dicts. When the transport
itself is down, a read or write raises Unavailable, and the caller makes no progress until it is back: an unreadable
exchange is never an empty one, and a present document that cannot be used reads as INVALID, never as absent. engineer_rollout_git.GitExchange is the Git branch transport; this module holds
none. Standard library only.
"""

from collections import namedtuple
from typing import Protocol

# A document as read, None when absent, and the version a write must name.
Read = namedtuple("Read", "document version")
ABSENT = Read(None, None)


class Invalid:
    """A document that is present but cannot be used: unreadable as a document, or malformed. A reader that gets it
    must not act as if the document were absent."""

    def __repr__(self):
        return "INVALID"


INVALID = Invalid()


class Unavailable(RuntimeError):
    """The exchange cannot be reached or used now. The message names the failing step, never remote output."""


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
