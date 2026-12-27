import { Navigate } from "@tanstack/react-router";

import { useMediaQuery } from "@/lib/hooks/use-media-query.ts";

import { useChannels } from "./use-channels.ts";

/** Opens the first channel. On a narrow window the list is the page (Tailwind's `md`). */
export function ChannelsIndexPage() {
  const narrow = useMediaQuery("(max-width: 767px)");
  const { listed } = useChannels();
  const first = listed?.[0];

  return narrow || first === undefined ? null : (
    <Navigate
      to="/channels/$fleet/$channel"
      params={{ fleet: first.id, channel: first.starbase.id }}
      replace
    />
  );
}
