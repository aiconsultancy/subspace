import { cn } from "cn";

import type { UserChoice } from "@/integrations/people/types.ts";

export function MentionSuggestions({
  id,
  people,
  active,
  onPick,
}: {
  readonly id: string;
  readonly people: readonly UserChoice[];
  readonly active: number;
  readonly onPick: (person: UserChoice) => void;
}) {
  return (
    <div
      id={id}
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- A textarea's mention choices form a custom listbox.
      role="listbox"
      aria-label="People to mention"
      className="absolute inset-x-0 top-full z-10 m-0 mt-1 max-h-52 list-none overflow-y-auto rounded-md border border-line bg-popover p-1 shadow-lg"
    >
      {people.map((person, index) => (
        <div key={person.id} role="presentation">
          <button
            id={`${id}-${String(index)}`}
            type="button"
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- The button activates a custom listbox option.
            role="option"
            aria-selected={index === active}
            tabIndex={-1}
            onMouseDown={(event) => {
              event.preventDefault();
            }}
            onClick={() => {
              onPick(person);
            }}
            className={cn(
              "block w-full truncate rounded px-2.5 py-1.5 text-left text-sm text-strong hover:bg-hair",
              index === active && "bg-select",
            )}
          >
            {person.displayName}
          </button>
        </div>
      ))}
    </div>
  );
}
