import { Navigate } from "@tanstack/react-router";

import { useChannels } from "./use-channels.ts";
import { useSingleColumn } from "./use-single-column.ts";

/** Opens the first channel. In a single column the list is the page. */
export function ChannelsIndexPage() {
  const single = useSingleColumn();
  const { listed } = useChannels();
  const first = listed?.[0];

  return single || first === undefined ? null : (
    <Navigate
      to="/channels/$fleet/$channel"
      params={{ fleet: first.id, channel: first.starbase.id }}
      replace
    />
  );
}
