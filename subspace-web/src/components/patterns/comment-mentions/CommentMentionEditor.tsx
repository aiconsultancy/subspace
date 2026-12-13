import { cn } from "cn";
import { useId, useLayoutEffect, useRef, useState } from "react";

import { Textarea } from "@/components/ui/input.tsx";
import { useAssignable } from "@/integrations/people/queries.ts";

import { editHistory, readSelection } from "./history.ts";
import { MentionPaint } from "./paint.tsx";
import { MentionSuggestions } from "./suggestions.tsx";
import {
  commentLimit,
  editMentionText,
  makeMention,
  mentionAtBoundary,
  mentionClipboard,
  mentionMarkup,
  mentionQuery,
  plainText,
  readMentionText,
  replaceMentionText,
} from "./text.ts";

import "./editor.css";

import type { ClipboardEvent, KeyboardEvent } from "react";
import type { UserChoice } from "@/integrations/people/types.ts";
import type { Selection } from "./history.ts";
import type { MentionText } from "./text.ts";

interface CommentMentionEditorProps {
  readonly id: string;
  readonly project: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
  readonly className?: string;
  readonly focusOnOpen?: boolean;
}

/** A textarea showing mention names while keeping the API's Markdown in its draft. */
export function CommentMentionEditor({
  id,
  project,
  value,
  onChange,
  placeholder,
  className,
  focusOnOpen = false,
}: CommentMentionEditorProps) {
  const input = useRef<HTMLTextAreaElement>(null);
  const paint = useRef<HTMLDivElement>(null);
  const pending = useRef<Selection | null>(null);
  const history = useRef<ReturnType<typeof editHistory>>(null);
  const expected = useRef(value);
  const selected = useRef<Selection>({ from: 0, to: 0 });
  const [caret, setCaret] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const listId = useId();
  const model = readMentionText(value);
  const query = caret === null ? null : mentionQuery(model, caret);
  const assignable = useAssignable(project, caret !== null);

  const people =
    query === null
      ? []
      : (assignable.data ?? [])
          .filter(({ displayName }) =>
            displayName.toLowerCase().includes(query.text.toLowerCase()),
          )
          .slice(0, 8);

  const highlighted = Math.min(active, Math.max(0, people.length - 1));

  useLayoutEffect(() => {
    if (expected.current !== value) {
      history.current?.clear();
      expected.current = value;
    }

    const selection = pending.current;

    if (selection !== null) {
      input.current?.setSelectionRange(selection.from, selection.to);
      pending.current = null;
    }
  }, [value]);

  useLayoutEffect(() => {
    if (focusOnOpen) input.current?.focus();
  }, [focusOnOpen]);

  useLayoutEffect(() => {
    const field = input.current;

    if (!field) return;

    const beforeEdit = () => {
      selected.current = readSelection(field);
    };

    field.addEventListener("beforeinput", beforeEdit);

    return () => {
      field.removeEventListener("beforeinput", beforeEdit);
    };
  }, []);

  function updateSelection(selection: Selection) {
    selected.current = selection;
    setCaret(selection.from === selection.to ? selection.to : null);
    setActive(0);
  }

  function publish(next: string, selection: Selection) {
    if (next === value) {
      input.current?.setSelectionRange(selection.from, selection.to);
    } else {
      expected.current = next;
      pending.current = selection;
      onChange(next);
    }

    updateSelection(selection);
  }

  function write(updated: MentionText, after: Selection, before?: Selection) {
    const next = mentionMarkup(updated);

    if (next.length > commentLimit) return;

    if (next !== value) {
      const trail = history.current ?? editHistory();

      history.current = trail;
      trail.add({ value, ...(before ?? selected.current) });
    }

    publish(next, after);
  }

  function replace(
    from: number,
    to: number,
    insert: MentionText,
    previous: Selection,
  ) {
    const end = from + insert.text.length;

    write(
      replaceMentionText(model, from, to, insert),
      { from: end, to: end },
      previous,
    );
  }

  function choose(person: UserChoice) {
    if (query === null || caret === null) return;

    replace(
      query.from,
      caret,
      makeMention(person.displayName, person.id),
      selected.current,
    );
    input.current?.focus();
    setCaret(null);
  }

  function copy(event: ClipboardEvent<HTMLTextAreaElement>, cut: boolean) {
    const selection = readSelection(event.currentTarget);
    const { from, to } = selection;
    const visible = model.text.slice(from, to);
    const markup = mentionMarkup(model, from, to);

    // Keep ordinary clipboard behaviour for text with no complete mention.
    if (markup === visible) return;

    event.preventDefault();
    event.clipboardData.setData("text/plain", visible);
    event.clipboardData.setData(mentionClipboard, markup);

    if (cut) replace(from, to, plainText(""), selection);
  }

  function paste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const clipboard = event.nativeEvent.clipboardData;

    if (typeof clipboard?.getData !== "function") return;

    const raw = clipboard.getData(mentionClipboard);

    if (raw === "") return;

    const insert = readMentionText(raw);
    const visible = clipboard.getData("text/plain");

    if (
      insert.text !== visible ||
      insert.mentions.length === 0 ||
      !insert.mentions.every(({ from, to, memberId }) =>
        assignable.data?.some(
          ({ id: choiceId, displayName }) =>
            choiceId.toLowerCase() === memberId &&
            makeMention(displayName, choiceId).text.trimEnd() ===
              insert.text.slice(from, to),
        ),
      )
    )
      return;

    event.preventDefault();
    const selection = readSelection(event.currentTarget);

    replace(selection.from, selection.to, insert, selection);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;

    const selection = readSelection(event.currentTarget);
    const command = event.metaKey || event.ctrlKey;

    if (
      command &&
      !event.altKey &&
      ["z", "y"].includes(event.key.toLowerCase())
    ) {
      event.preventDefault();

      const edit = history.current?.move(
        { value, ...selection },
        event.key.toLowerCase() === "z" && !event.shiftKey,
      );

      if (edit) publish(edit.value, edit);

      return;
    }

    if (
      !command &&
      selection.from === selection.to &&
      (event.key === "Backspace" || event.key === "Delete")
    ) {
      const mention = mentionAtBoundary(
        model,
        selection.from,
        event.key === "Backspace",
      );

      if (mention) {
        event.preventDefault();
        replace(mention.from, mention.to, plainText(""), selection);
      }
    }

    if (people.length === 0 || command || event.defaultPrevented) return;

    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      setActive(
        (highlighted + (event.key === "ArrowDown" ? 1 : -1) + people.length) %
          people.length,
      );
    } else if (event.key === "Enter") {
      const person = people[highlighted];

      if (person) {
        event.preventDefault();
        choose(person);
      }
    } else if (event.key === "Escape") {
      event.stopPropagation();
      setCaret(null);
    }
  }

  return (
    <div className="relative">
      {model.mentions.length > 0 ? (
        <MentionPaint ref={paint} value={model} />
      ) : null}
      <Textarea
        ref={input}
        id={id}
        placeholder={placeholder}
        value={model.text}
        maxLength={commentLimit}
        aria-autocomplete="list"
        aria-controls={people.length > 0 ? listId : undefined}
        aria-activedescendant={
          people.length > 0 ? `${listId}-${String(highlighted)}` : undefined
        }
        className={cn(
          "mention-editor__input",
          model.mentions.length > 0 && "mention-editor__input--painted",
          className,
        )}
        onChange={(event) => {
          const field = event.currentTarget;

          const after = readSelection(field);

          write(
            editMentionText(model, field.value, selected.current, after.to),
            after,
          );
        }}
        onSelect={(event) => {
          updateSelection(readSelection(event.currentTarget));
        }}
        onScroll={(event) => {
          if (paint.current)
            paint.current.scrollTop = event.currentTarget.scrollTop;
        }}
        onBlur={() => {
          setCaret(null);
        }}
        onKeyDown={onKeyDown}
        onCopy={(event) => {
          copy(event, false);
        }}
        onCut={(event) => {
          copy(event, true);
        }}
        onPaste={paste}
      />
      {people.length > 0 ? (
        <MentionSuggestions
          id={listId}
          people={people}
          active={highlighted}
          onPick={choose}
        />
      ) : null}
    </div>
  );
}
