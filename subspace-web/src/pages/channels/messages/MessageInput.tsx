import { useState } from "react";

import { MentionSuggestions } from "@/components/patterns/comment-mentions/suggestions.tsx";
import { useSuggestions } from "@/components/patterns/comment-mentions/use-suggestions.ts";
import { Textarea } from "@/components/ui/input.tsx";
import { useMediaQuery } from "@/lib/hooks/use-media-query.ts";

import {
  chosenNick,
  readNickQuery,
  suggestOfficers,
} from "./nick-suggestions.ts";

import type { KeyboardEvent, RefObject } from "react";
import type { Suggestion } from "@/components/patterns/comment-mentions/suggestions.tsx";
import type { Officer } from "@/pages/channels/channels.ts";

export interface MessageInputProps {
  readonly ref: RefObject<HTMLTextAreaElement | null>;
  readonly label: string;
  /** The ID of what says why sending waits. */
  readonly describedBy: string | undefined;
  readonly text: string;
  readonly officers: readonly Officer[];
  readonly onChange: (text: string) => void;
  readonly onSend: () => void;
}

/** A message's text, which suggests the officers it could address. */
export function MessageInput({
  ref,
  label,
  describedBy,
  text,
  officers,
  onChange,
  onSend,
}: MessageInputProps) {
  const [caret, setCaret] = useState<number | null>(null);
  // An on-screen keyboard has no Shift+Enter, so there Enter is a new line.
  const isTouch = useMediaQuery("(pointer: coarse)");
  const query = caret === null ? null : readNickQuery(text, caret);
  const choices = query === null ? [] : suggestOfficers(officers, query);

  const suggestions = useSuggestions({
    choices,
    // A message of one word is sent by Enter, whoever's name starts like it.
    preselect: query?.mention === true,
    onPick: choose,
    onClose: () => {
      setCaret(null);
    },
  });

  function choose({ id: nick }: Suggestion) {
    const field = ref.current;

    if (field === null || query === null || caret === null) return;

    field.setRangeText(chosenNick(query, nick), query.from, caret, "end");
    onChange(field.value);
    setCaret(null);
    field.focus();
  }

  function moveCaret({ selectionStart, selectionEnd }: HTMLTextAreaElement) {
    setCaret(selectionStart === selectionEnd ? selectionEnd : null);
    suggestions.reset();
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Safari ends a composition before the Enter that ended it comes, and
    // tells that Enter from others only by this key code.
    // oxlint-disable-next-line typescript/no-deprecated -- Nothing else tells.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;

    suggestions.onKeyDown(event);

    if (
      event.key !== "Enter" ||
      event.shiftKey ||
      event.defaultPrevented ||
      isTouch
    )
      return;

    event.preventDefault();
    onSend();
  }

  return (
    <div className="relative">
      <Textarea
        ref={ref}
        rows={2}
        aria-label={label}
        aria-describedby={describedBy}
        aria-autocomplete="list"
        aria-controls={choices.length > 0 ? suggestions.id : undefined}
        aria-activedescendant={suggestions.activeId}
        placeholder={label}
        value={text}
        className="field-sizing-content max-h-40 min-h-[calc(2lh+4px)] resize-none border-0 bg-transparent px-1 py-0.5 focus-visible:outline-none max-md:text-base"
        onChange={({ currentTarget }) => {
          onChange(currentTarget.value);
          moveCaret(currentTarget);
        }}
        onSelect={({ currentTarget }) => {
          moveCaret(currentTarget);
        }}
        onBlur={() => {
          setCaret(null);
        }}
        onKeyDown={onKeyDown}
      />
      {choices.length > 0 ? (
        <MentionSuggestions
          id={suggestions.id}
          people={choices}
          active={suggestions.active}
          onPick={choose}
          above
        />
      ) : null}
    </div>
  );
}
