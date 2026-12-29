import { useEffect } from "react";

import { useReadRecord } from "@/integrations/chat/read-record.ts";
import { useAllChats, useFleetChats } from "@/integrations/chat/use-chats.ts";

import { channelsOf } from "./channels.ts";
import { commsMessages } from "./messages/comms.ts";

import type { FleetChats } from "@/integrations/chat/fleet-chats.ts";
import type { Channel, FleetChannels } from "./channels.ts";
import type { CommsMessage } from "./messages/comms.ts";

/** A message for the person, with where it was said. */
export interface FleetMessage extends CommsMessage {
  readonly fleet: FleetChannels;
  readonly channel: Channel;
}

/** What is held of each channel of these fleets, where their chat is open. */
export function openViews(chats: FleetChats, fleets: readonly FleetChannels[]) {
  return fleets.flatMap((fleet) =>
    channelsOf(fleet).flatMap((channel) => {
      const view = chats.get(fleet.id)?.getChannel(channel.name) ?? null;

      return view === null ? [] : [{ fleet, channel, view }];
    }),
  );
}

/** Every mention and reply for the person that is held of these fleets, newest first. */
export function useCommsMessages(
  fleets: readonly FleetChannels[],
): readonly FleetMessage[] {
  const chats = useAllChats();
  const record = useReadRecord();

  return openViews(chats, fleets)
    .flatMap(({ fleet, channel, view }) =>
      commsMessages(view, fleet.officers, record.get({ fleet, channel })).map(
        (message) => ({ ...message, fleet, channel }),
      ),
    )
    .toSorted((left, right) => right.line.time - left.line.time);
}

/**
 * Keep the authorised chats open across scope changes. Record the initial read
 * marker once the first history arrives, using the latest message if absent.
 */
export function useChannelChats(
  fleets: readonly FleetChannels[],
  readAt: number,
) {
  useFleetChats(
    fleets.flatMap(({ chat }) => chat ?? []),
    readAt,
  );

  const chats = useAllChats();
  const record = useReadRecord();

  useEffect(() => {
    record.start(
      openViews(chats, fleets).flatMap(({ fleet, channel, view }) =>
        view.older === "available" || view.older === "none"
          ? [
              {
                fleet,
                channel,
                since: view.readUntil ?? view.lines.at(-1)?.time ?? 0,
              },
            ]
          : [],
      ),
    );
  });
}
