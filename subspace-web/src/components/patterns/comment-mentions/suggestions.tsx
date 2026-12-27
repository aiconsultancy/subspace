import { cn } from "cn";

import { suggestionId } from "./use-suggestions.ts";

export interface Suggestion {
  readonly id: string;
  readonly displayName: string;
  /** Tells apart those with one name, such as a nick. */
  readonly detail?: string;
}

export interface MentionSuggestionsProps<Choice extends Suggestion> {
  readonly id: string;
  readonly people: readonly Choice[];
  readonly active: number | null;
  readonly onPick: (person: Choice) => void;
  /** Opens above the text, for a box at the foot of the page. */
  readonly above?: boolean;
}

export function MentionSuggestions<Choice extends Suggestion>({
  id,
  people,
  active,
  onPick,
  above = false,
}: MentionSuggestionsProps<Choice>) {
  return (
    <div
      id={id}
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- A textarea's mention choices form a custom listbox.
      role="listbox"
      aria-label="People to mention"
      className={cn(
        "absolute inset-x-0 z-10 m-0 max-h-52 list-none overflow-y-auto rounded-md border border-line bg-popover p-1 shadow-lg",
        above ? "bottom-full mb-1" : "top-full mt-1",
      )}
    >
      {people.map((person, index) => (
        <div key={person.id} role="presentation">
          <button
            id={suggestionId(id, index)}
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
              "block w-full truncate rounded px-2.5 py-1.5 text-left text-sm text-strong hover:bg-hair max-md:min-h-11",
              index === active && "bg-select",
            )}
          >
            {person.displayName}
            {person.detail === undefined ? null : (
              <span className="ml-2 text-muted-foreground">
                {person.detail}
              </span>
            )}
          </button>
        </div>
      ))}
    </div>
  );
}
