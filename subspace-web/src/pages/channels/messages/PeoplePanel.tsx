import { ScrollRegion } from "@/components/patterns/ScrollRegion.tsx";

import { readPeople } from "./people.ts";
import { PeopleList } from "./PeopleList.tsx";

import type { Conversation } from "./conversation.ts";

export interface PeoplePanelProps {
  readonly conversation: Conversation;
}

/** Who is in the channel, those who are away apart. */
export function PeoplePanel({ conversation }: PeoplePanelProps) {
  const people = readPeople(conversation);

  return (
    <ScrollRegion
      label="People"
      className="relative min-h-0 flex-1 space-y-4.5 overflow-y-auto p-4"
    >
      <PeopleList
        heading="Here now"
        people={people.filter(({ away }) => !away)}
      />
      <PeopleList heading="Away" people={people.filter(({ away }) => away)} />
      {conversation.view.joined ? null : (
        <p className="text-muted-foreground">
          You see who is here once you are in the channel.
        </p>
      )}
    </ScrollRegion>
  );
}
