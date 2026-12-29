import { useRouter } from "@tanstack/react-router";
import { cn } from "cn";
import { useRef } from "react";

import { ContentTabIndexContext } from "@/components/content/content-tab-index.ts";

import { openAfterSelection, selectedRange } from "./open-after-selection.ts";

import type { KeyboardEvent, MouseEvent, PointerEvent, ReactNode } from "react";

export interface MessageArticleProps {
  /** Who wrote the message. */
  readonly from: string;
  readonly continues: boolean;
  readonly inThread: boolean;
  readonly selected: boolean;
  readonly openReplies: (() => void) | undefined;
  /** The message's own, which the links and buttons in it share. */
  readonly tabIndex: -1 | 0;
  readonly children: ReactNode;
}

function isRowTarget({
  target,
  currentTarget,
}: Pick<MouseEvent, "target" | "currentTarget">) {
  return (
    target instanceof Element &&
    currentTarget.contains(target) &&
    target.closest(
      "a, button, input, summary, label, textarea, select, [role=button], [role=link], [contenteditable=true], [tabindex]",
    ) === currentTarget
  );
}

/** The place of a message in its list, which the keyboard goes to. */
export function MessageArticle({
  from,
  continues,
  inThread,
  selected,
  openReplies,
  tabIndex,
  children,
}: MessageArticleProps) {
  const { history } = useRouter();

  const beforeClick = useRef<{
    readonly fromRow: boolean;
    readonly selection: Range | undefined;
  }>(undefined);

  const rememberPress = (event: PointerEvent) => {
    beforeClick.current = {
      fromRow: isRowTarget(event),
      selection: selectedRange(),
    };
  };

  // The actual link remains available to Tab and assistive technology.
  // Leave native controls, including links inside the text, and selections alone.
  const activate = (event: MouseEvent | KeyboardEvent) => {
    if (
      !openReplies ||
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;

    if ("key" in event) {
      if (
        event.key !== "Enter" ||
        event.target !== event.currentTarget ||
        event.repeat
      )
        return;
    } else if (
      event.button !== 0 ||
      event.detail > 1 ||
      // Releasing off a control can retarget its click to the article.
      (event.detail > 0 && beforeClick.current?.fromRow === false) ||
      !isRowTarget(event)
    )
      return;

    if ("key" in event) openReplies();
    else
      openAfterSelection(
        event,
        openReplies,
        history,
        beforeClick.current?.selection,
      );
  };

  return (
    <ContentTabIndexContext value={tabIndex}>
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- A shortcut to the replies link, without nesting buttons inside a link. */}
      <article
        aria-label={`Message from ${from}`}
        aria-current={selected || undefined}
        onClick={openReplies ? activate : undefined}
        onPointerDownCapture={openReplies ? rememberPress : undefined}
        onKeyDown={openReplies ? activate : undefined}
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- The arrow keys go from message to message.
        tabIndex={tabIndex}
        className={cn(
          "group/message relative flex gap-2.5 rounded-md px-2 hover:bg-foreground/4 focus:bg-foreground/4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring",
          selected &&
            "bg-select/50 hover:bg-select/50 focus:bg-select/50 dark:bg-select dark:hover:bg-select dark:focus:bg-select",
          openReplies && "cursor-pointer",
          continues ? "py-0.5" : "py-[7px]",
          // In line with the headings of its panel.
          inThread && "-mx-2",
        )}
      >
        {children}
      </article>
    </ContentTabIndexContext>
  );
}
