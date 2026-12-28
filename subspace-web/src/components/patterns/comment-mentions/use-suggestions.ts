import { useId, useState } from "react";

import type { KeyboardEvent } from "react";

export interface SuggestionsOptions<Choice> {
  readonly choices: readonly Choice[];
  /** What is typed of a name, by which these were found. */
  readonly typed: string | undefined;
  readonly onPick: (choice: Choice) => void;
  readonly onClose: () => void;
  /** Whether Enter takes the first choice before an arrow key chose one. */
  readonly preselect?: boolean;
}

/** A textarea's suggestions, which its keys work while the text keeps the focus. */
export function useSuggestions<Choice>({
  choices,
  typed,
  onPick,
  onClose,
  preselect = true,
}: SuggestionsOptions<Choice>) {
  const id = useId();
  const [chosen, setChosen] = useState<number | null>(null);
  const count = choices.length;
  const first = preselect ? 0 : null;
  const active = chosen === null ? first : Math.min(chosen, count - 1);

  function onKeyDown(event: KeyboardEvent) {
    if (count === 0 || event.metaKey || event.ctrlKey || event.defaultPrevented)
      return;

    const choice = active === null ? undefined : choices[active];

    if (event.key === "ArrowDown") {
      event.preventDefault();
      setChosen(((active ?? -1) + 1) % count);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setChosen(((active ?? 0) - 1 + count) % count);
    } else if (event.key === "Enter" && choice !== undefined) {
      event.preventDefault();
      onPick(choice);
    } else if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
    }
  }

  return {
    id,
    choices,
    typed,
    active,
    onPick,
    /** For the textarea's `aria-controls`; undefined while nothing shows. */
    listId: count === 0 ? undefined : id,
    /** For the textarea's `aria-activedescendant`. */
    activeId:
      count === 0 || active === null ? undefined : suggestionId(id, active),
    /** For the textarea. */
    onKeyDown,
    /** Back to the first choice, for another list. */
    reset: () => {
      setChosen(null);
    },
  };
}

/** What `MentionSuggestions` shows. */
export type Suggestions<Choice> = Pick<
  ReturnType<typeof useSuggestions<Choice>>,
  "active" | "choices" | "id" | "onPick" | "typed"
>;

/** The element ID of one choice in the list `id`. */
export const suggestionId = (id: string, index: number) =>
  `${id}-${String(index)}`;
