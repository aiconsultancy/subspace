import { useRef } from "react";

import { getRouteApi } from "@tanstack/react-router";

import { withoutDetails } from "./details-search.ts";
import { DetailsHeader } from "./DetailsHeader.tsx";
import { PeoplePanel } from "./PeoplePanel.tsx";
import { ThreadPanel } from "./ThreadPanel.tsx";
import { usePanelFocus } from "./use-panel-focus.ts";

import type { KeyboardEvent } from "react";
import type { Conversation } from "./conversation.ts";

export interface DetailsPanelProps {
  readonly conversation: Conversation;
  readonly shown: "people" | "thread";
}

const route = getRouteApi("/_shell/channels/$fleet/$channel");

/** Beside a channel: one of its threads, or who is in it. */
export function DetailsPanel({ conversation, shown }: DetailsPanelProps) {
  const { thread } = route.useSearch();
  const navigate = route.useNavigate();
  const panel = useRef<HTMLElement>(null);
  const opened = shown === "thread" ? thread : undefined;

  usePanelFocus(panel, opened ?? "people");

  const onKeyDown = (event: KeyboardEvent) => {
    if (
      event.key === "Escape" &&
      !event.defaultPrevented &&
      !event.nativeEvent.isComposing
    )
      void navigate({ search: withoutDetails });
  };

  return (
    // Escape bubbles from what is inside the panel.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <aside
      ref={panel}
      aria-label="Channel details"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="absolute inset-y-0 right-0 z-10 flex w-full flex-col bg-sidebar outline-none @md:w-85 @md:border-l @md:border-line @md:shadow-lg @3xl:static @3xl:w-78 @3xl:shrink-0 @3xl:shadow-none"
    >
      <DetailsHeader
        shown={opened === undefined ? "people" : "thread"}
        hasThread={thread !== undefined}
      />
      {opened === undefined ? (
        <PeoplePanel conversation={conversation} />
      ) : (
        <ThreadPanel key={opened} conversation={conversation} opened={opened} />
      )}
    </aside>
  );
}
