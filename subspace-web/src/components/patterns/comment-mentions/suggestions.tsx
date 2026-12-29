import { cn } from "cn";
import { useLayoutEffect, useRef } from "react";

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

/** Scrolls as little as shows all of an element, and not at all when it shows. */
function show(element: Element | null | undefined) {
  // Jsdom cannot scroll.
  if (element && "scrollIntoView" in element)
    element.scrollIntoView({ block: "nearest" });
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

  // The text keeps the focus, so nothing else brings these into view: a column
  // or a short window can cut the list, and the keys can choose what is cut.
  useLayoutEffect(() => {
    if (open) show(list.current);
  }, [open]);

  useLayoutEffect(() => {
    show(list.current?.querySelectorAll("button")[active ?? -1]);
  }, [active]);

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
