import { cn } from "cn";
import { useLayoutEffect, useRef } from "react";

import { staysInPlace } from "@/lib/focus-in-view.ts";

import { suggestionId } from "./use-suggestions.ts";

import type { Suggestions } from "./use-suggestions.ts";

export interface Suggestion {
  readonly id: string;
  readonly displayName: string;
  /** Tells apart those with one name, such as a nick. */
  readonly detail?: string;
}

export interface MentionSuggestionsProps<Choice extends Suggestion> {
  readonly suggestions: Suggestions<Choice>;
  /** Opens above the text, for a box at the foot of the page. */
  readonly above?: boolean;
}

/**
 * The people a textarea suggests; nothing while there are none. Its key is
 * what is typed of a name, so that the list for more of it starts at its top.
 */
export function MentionSuggestions<Choice extends Suggestion>({
  suggestions: { id, choices, active, onPick },
  above = false,
}: MentionSuggestionsProps<Choice>) {
  const list = useRef<HTMLDivElement>(null);
  const open = choices.length > 0;

  // The text keeps the focus, so nothing else brings the choice into view.
  // Only this list scrolls, and not the page around the text.
  useLayoutEffect(() => {
    const area = list.current;
    const option = area?.querySelectorAll("button")[active ?? -1];

    if (!area || !option) return;

    const { offsetTop, offsetHeight } = option;

    area.scrollTop = Math.min(
      offsetTop,
      Math.max(area.scrollTop, offsetTop + offsetHeight - area.clientHeight),
    );
  }, [active]);

  // A column that scrolls by itself would cut the list at its end.
  useLayoutEffect(() => {
    if (open && list.current && staysInPlace(list.current))
      list.current.scrollIntoView({ block: "nearest" });
  }, [open]);

  if (!open) return null;

  return (
    <div
      ref={list}
      id={id}
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- A textarea's mention choices form a custom listbox.
      role="listbox"
      aria-label="People to mention"
      className={cn(
        "absolute inset-x-0 z-10 m-0 max-h-52 list-none overflow-y-auto rounded-md border border-line bg-popover p-1 shadow-lg",
        above ? "bottom-full mb-1" : "top-full mt-1",
      )}
    >
      {choices.map((person, index) => (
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
