import { foldName } from "@/lib/irc/message.ts";

import { findOfficer } from "./sender.ts";

import type { ChannelView } from "@/lib/irc/channel-log.ts";
import type { Officer, Rank } from "@/pages/channels/channels.ts";
import type { Conversation } from "./conversation.ts";

/** Someone in a channel now. */
export interface Person {
  readonly nick: string;
  readonly name: string;
  /** Null for a person, whose role the fleet's record does not have. */
  readonly rank: Rank | null;
  readonly away: boolean;
}

/** An officer by name, and anyone else by nick. */
export const nameOf = (officers: readonly Officer[], nick: string) =>
  findOfficer(officers, nick)?.name ?? nick;

const holds = (nicks: readonly string[], nick: string) =>
  nicks.some((other) => foldName(other) === foldName(nick));

/** Whether the person with this nick is in the channel and not away. */
export const isHere = ({ people, away }: ChannelView, nick: string) =>
  holds(people, nick) && !holds(away, nick);

/** Who is in a channel: people by name, then the fleet's officers by rank. */
export function readPeople({
  fleet: { officers },
  view,
}: Conversation): Person[] {
  const placeOf = ({ nick }: Person) =>
    officers.findIndex((officer) => officer.nick === nick);

  return view.people
    .flatMap((nick): Person[] => {
      const officer = findOfficer(officers, nick);

      // One who left the fleet is named on old messages only.
      if (officer?.available === false) return [];

      return [
        {
          nick: officer?.nick ?? nick,
          name: officer?.name ?? nick,
          rank: officer?.rank ?? null,
          away: holds(view.away, nick),
        },
      ];
    })
    .toSorted(
      (left, right) =>
        placeOf(left) - placeOf(right) || left.name.localeCompare(right.name),
    );
}
