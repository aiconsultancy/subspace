import { getRouteApi, useRouter } from "@tanstack/react-router";
import { cn } from "cn";

import { useCallback, useRef, useState } from "react";

import { PaneDivider } from "@/components/patterns/PaneDivider.tsx";
import { usePaneWidth } from "@/lib/hooks/use-pane-width.ts";
import { useChannelView, useChat } from "@/integrations/chat/use-chats.ts";

import { ChannelColumn } from "./ChannelColumn.tsx";
import { DetailsPanel } from "./messages/DetailsPanel.tsx";

import type { Channel, FleetChannels } from "./channels.ts";

export interface OpenChannelProps {
  readonly fleet: FleetChannels;
  readonly channel: Channel;
}

const route = getRouteApi("/_shell/channels/$fleet/$channel");

/** A channel, with the thread or the people opened beside it. */
export function OpenChannel({ fleet, channel }: OpenChannelProps) {
  const { details, thread } = route.useSearch();
  const router = useRouter();
  const chat = useChat(fleet.id);
  const view = useChannelView(chat, channel.name);

  const conversation =
    chat === null || view === null ? null : { fleet, channel, chat, view };

  /** The thread that is open; undefined while the people are. */
  const opened = details === "thread" ? thread : undefined;
  const isPanelOpen = conversation !== null && details !== undefined;

  const { ref, width, divider, fits } = usePaneWidth({
    key:
      opened === undefined
        ? "subspace.channels.peopleWidth"
        : "subspace.channels.threadWidth",
    side: "right",
    initial: opened === undefined ? 310 : (available) => available / 2,
    min: opened === undefined ? 280 : 360,
    reserve: 360,
  });

  const [expanded, setExpanded] = useState(false);
  const split = fits && !expanded;
  const closeRef = useRef<HTMLAnchorElement>(null);

  const retainFocus = useCallback(
    (element: HTMLElement | null) => {
      if (!element) return;

      return () => {
        const { search } = router.state.location;

        // Opening another view owns focus and records the element that opened it.
        if (search["details"] !== details || search["thread"] !== thread)
          return;

        if (element.contains(document.activeElement))
          closeRef.current?.focus({ preventScroll: true });
      };
    },
    [details, router, thread],
  );

  if (!isPanelOpen && expanded) setExpanded(false);

  return (
    <div ref={ref} className="relative flex min-h-0 flex-1">
      <div
        ref={split ? retainFocus : undefined}
        // Keep the channel at its split width behind an expanded thread.
        style={{
          marginRight: isPanelOpen && expanded && fits ? width : undefined,
        }}
        className={cn(
          "flex min-w-0 flex-1 flex-col",
          // A panel that covers the channel hides it from the keyboard too.
          isPanelOpen && !split && "invisible",
        )}
      >
        <ChannelColumn
          fleet={fleet}
          channel={channel}
          conversation={conversation}
          detailsShown={isPanelOpen}
        />
      </div>
      {isPanelOpen && split ? (
        <PaneDivider
          ref={retainFocus}
          divider={divider}
          label={opened === undefined ? "Resize people" : "Resize thread"}
        />
      ) : null}
      {isPanelOpen ? (
        <DetailsPanel
          closeRef={closeRef}
          retainFocus={retainFocus}
          conversation={conversation}
          opened={opened}
          hasThread={thread !== undefined}
          width={split ? width : undefined}
          toggleExpanded={
            fits
              ? () => {
                  setExpanded(!expanded);
                }
              : undefined
          }
        />
      ) : null}
    </div>
  );
}
