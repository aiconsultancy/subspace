import { useQuery } from "@tanstack/react-query";
import { useServices } from "@/app/services-context.ts";
import { fleetDirectoryQuery } from "@/integrations/fleets/queries.ts";
import { operatedChannels } from "./channels.ts";
import { useChannelChats, useCommsMessages } from "./use-comms.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { readStored, writeStored } from "@/lib/storage.ts";
import { useEffect } from "react";
import { useLocation, useParams } from "@tanstack/react-router";

type Roles = Parameters<typeof operatedChannels>[1];

/** Follow all chats on Channels. Elsewhere keep only the last viewed fleet in scope. */
export function useShellChats(
  operated: Roles,
  listed: Roles,
  readAt: number,
  failed: boolean,
) {
  const { api } = useServices();
  const { me } = useIdentity();
  const storageKey = `subspace.chat.recent.${me.userId}`;
  const recent = readStored("session", storageKey);
  const { fleet } = useParams({ strict: false });

  const channels = useLocation({
    select: ({ pathname }) => pathname.startsWith("/channels"),
  });

  const { data: directory = [], isError } = useQuery({
    ...fleetDirectoryQuery(api),
    enabled: channels || listed.some(({ id }) => id === recent),
  });

  const fleets = operatedChannels(directory, operated, new Map());

  const visible = fleets.filter(({ id }) =>
    listed.some((item) => item.id === id),
  );

  const selected = fleets.find(
    ({ id, chat }) => id === fleet && channels && chat !== null,
  )?.id;

  const background = visible.filter(({ id }) => id === recent);

  useEffect(() => {
    if (selected) writeStored("session", storageKey, selected);
  }, [selected, storageKey]);

  const followed = channels ? fleets : background;

  useChannelChats(failed || isError ? [] : followed, readAt);

  return useCommsMessages(visible);
}
