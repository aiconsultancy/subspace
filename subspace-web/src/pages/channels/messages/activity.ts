import { foldName } from "@/lib/irc/names.ts";

import { isHere } from "./people.ts";
import { isStale } from "./request-label.ts";
import { nameOf } from "./sender.ts";

import type { Conversation } from "./conversation.ts";

/** The officers who are here and at work, each with their newest request. */
function readWork({ fleet, view }: Conversation, now: number) {
  const newestFirst = [...view.requests.values()]
    .flatMap(({ officers }) => officers)
    .filter((officer) => officer.active && !isStale(officer, now))
    .toSorted((left, right) => right.reported - left.reported);

  return fleet.officers.flatMap(({ available, nick, name }) => {
    const newest = newestFirst.find(
      ({ officer }) => foldName(officer) === foldName(nick),
    );

    return available && newest !== undefined && isHere(view, nick)
      ? [
          {
            nick: foldName(nick),
            text: `${name} is ${newest.label.toLowerCase()}…`,
          },
        ]
      : [];
  });
}

function describeTyping(names: readonly string[]) {
  const [first, second] = names;

  if (first === undefined) return [];

  if (second === undefined) return [`${first} is typing…`];

  return names.length === 2
    ? [`${first} and ${second} are typing…`]
    : [`${names.length} people are typing…`];
}

/** `Perseus is using a tool… · Ada Kim is typing…`; empty when all is quiet. */
export function describeActivity(conversation: Conversation, now: number) {
  const { fleet, view } = conversation;
  const work = readWork(conversation, now);

  const typing = view.typing
    .filter((typist) => !work.some(({ nick }) => nick === foldName(typist)))
    .map((typist) => nameOf(fleet.officers, typist));

  return [...work.map(({ text }) => text), ...describeTyping(typing)].join(
    " · ",
  );
}
