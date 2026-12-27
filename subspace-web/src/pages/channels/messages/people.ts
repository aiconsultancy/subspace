import { foldName } from "@/lib/irc/message.ts";

import { findOfficer } from "./sender.ts";

import type { ChannelView } from "@/lib/irc/channel-log.ts";
import type { Person } from "@/lib/irc/model.ts";
import type { Officer, Rank } from "@/pages/channels/channels.ts";
import type { Conversation } from "./conversation.ts";

/** Someone in a channel now, by the name the fleet's record has. */
export interface NamedPerson extends Person {
  readonly name: string;
  /** Null for a person, whose role the record does not have. */
  readonly rank: Rank | null;
}

/** An officer by name, and anyone else by nick. */
export const nameOf = (officers: readonly Officer[], nick: string) =>
  findOfficer(officers, nick)?.name ?? nick;

/** Whether the person with this nick is in the channel and not away. */
export const isHere = ({ people }: ChannelView, nick: string) =>
  people.some(
    (person) => !person.away && foldName(person.nick) === foldName(nick),
  );

/** Who is in a channel: people by name, then the fleet's officers by rank. */
export function readPeople({
  fleet: { officers },
  view,
}: Conversation): NamedPerson[] {
  const placeOf = ({ nick }: Person) =>
    officers.findIndex((officer) => officer.nick === nick);

  return view.people
    .flatMap(({ nick, away }): NamedPerson[] => {
      const officer = findOfficer(officers, nick);

      // One who left the fleet is named on old messages only.
      if (officer?.available === false) return [];

      return [
        {
          nick: officer?.nick ?? nick,
          name: officer?.name ?? nick,
          rank: officer?.rank ?? null,
          away,
        },
      ];
    })
    .toSorted(
      (left, right) =>
        placeOf(left) - placeOf(right) || left.name.localeCompare(right.name),
    );
}
