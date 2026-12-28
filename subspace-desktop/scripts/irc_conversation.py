"""The form of a conversation that `irc-history-fixture.py` plays on a loopback IRC server."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class Thread:
    """A request to the captain, in a thread of its own."""

    ask: str
    # (progress stage, seconds before it)
    steps: tuple[tuple[str, int], ...]
    # (who, text, parent): `parent` is the index of the earlier reply it answers, or None for the request.
    replies: tuple[tuple[str, str, int | None], ...]
    # With --attributed: the request as another person's agent sends it.
    attributed: str | None = None


@dataclass(frozen=True)
class Conversation:
    """One fleet's channels, and the talk in the channel of one of its ships.
    The fields with a default are for options that only some conversations take."""

    # What the nick of each agent starts with. Everyone else is a person.
    prefix: str
    captain: str
    # The person who makes the requests in `threads`.
    asker: str
    # The channel of the captain's ship, where everything is said.
    channel: str
    topics: dict[str, str]
    # The other captains' channels too, by nick.
    ship_channels: dict[str, str]
    speakers: tuple[str, ...]
    # (who, text)
    lines: tuple[tuple[str, str], ...]
    status: str
    threads: tuple[Thread, ...]
    # With --reactions: (index in `lines`, who, reaction). People only.
    reactions: tuple[tuple[int, str, str], ...]
    # With --reactions and --thread: a person's reaction to the last thread's request, which is still running.
    stop_reaction: tuple[str, str] | None = None
    # With --late-after: what arrives after the capture build has joined.
    late: tuple[tuple[str, str], ...] = ()
    # With --comms: what arrives instead, for the capture build's nick.
    comms: tuple[tuple[str, str], ...] = ()
    # With --repeats: more lines, and more late ones.
    repeats: tuple[tuple[str, str], ...] = ()
    late_repeats: tuple[tuple[str, str], ...] = ()
    # With --decision: the recorded decision that the captain asks about.
    decision: str | None = None

    def is_agent(self, nick):
        return nick.startswith(self.prefix)

    def channels_for(self, nick):
        """The channels that `nick` sits in."""
        return [name for name in self.topics if name == f'#{self.prefix}starbase'
                or (self.is_agent(nick) and name == f'#{self.prefix}command')
                or name == self.ship_channels.get(nick) or (name == self.channel and nick in dict(self.lines))]
