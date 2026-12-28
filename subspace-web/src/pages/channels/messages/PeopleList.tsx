import { Avatar } from "@/components/patterns/Avatar.tsx";

import { PanelSection } from "./PanelSection.tsx";

import type { NamedPerson } from "./people.ts";

export interface PeopleListProps {
  readonly heading: string;
  readonly people: readonly NamedPerson[];
}

/** Some of a channel's people, under a heading; nothing without any. */
export function PeopleList({ heading, people }: PeopleListProps) {
  if (people.length === 0) return null;

  return (
    <PanelSection heading={heading}>
      <ul>
        {people.map(({ nick, name, rank }) => (
          <li key={nick} className="flex min-h-9 items-center gap-2">
            <Avatar
              name={name}
              kind={rank === null ? "human" : "agent"}
              size="sm"
              decorative
              className="size-5.5"
            />
            <span className="min-w-0 flex-1 wrap-anywhere">{name}</span>
            <span className="shrink-0 text-xs text-muted-foreground">
              {rank}
            </span>
          </li>
        ))}
      </ul>
    </PanelSection>
  );
}
