import { useQuery } from "@tanstack/react-query";
import { useServices } from "@/app/services-context.ts";
import { fleetDirectoryQuery } from "@/integrations/fleets/queries.ts";
import { operatedChannels } from "./channels.ts";
import { useChannelChats, useCommsMessages } from "./use-comms.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { readStored, writeStored } from "@/lib/storage.ts";
import { inboxReadDenied } from "@/integrations/notifications/queries.ts";
import { useEffect, useState } from "react";
import { useLocation, useParams } from "@tanstack/react-router";

type Roles = Parameters<typeof operatedChannels>[1];

/** Follow all chats on Channels. Elsewhere keep only the last viewed fleet in scope. */
export function useShellChats(
  operated: Roles,
  listed: Roles,
  readAt: number,
  rolesError: Error | null,
) {
  const { api } = useServices();
  const { me } = useIdentity();
  const storageKey = `subspace.chat.recent.${me.userId}`;

  const [last, setLast] = useState(() => ({
    key: storageKey,
    id: readStored("session", storageKey),
  }));

  const recent = last.key === storageKey ? last.id : null;
  const { fleet } = useParams({ strict: false });

  const channels = useLocation({
    select: ({ pathname }) => pathname.startsWith("/channels"),
  });

  const { data: directory = [], error } = useQuery({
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

  if (selected !== undefined && selected !== recent)
    setLast({ key: storageKey, id: selected });

  useEffect(() => {
    if (selected) writeStored("session", storageKey, selected);
  }, [selected, storageKey]);

  const followed = channels ? fleets : background;

  const denied = inboxReadDenied(rolesError) || inboxReadDenied(error);

  useChannelChats(denied ? [] : followed, readAt);

  return useCommsMessages(visible);
}
