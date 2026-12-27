import { useState } from "react";

import type { LiveStatus } from "@/lib/live/live-updates.ts";

/**
 * Whether live updates failed and have not come back. It stays true while
 * the connection is retried, and a routine reconnection is not a failure.
 */
export function useLiveFailure(status: LiveStatus) {
  const [failed, setFailed] = useState(false);
  const retrying = status === "connecting" || status === "reconnecting";
  const failing = status === "unavailable" || (failed && retrying);

  if (failing !== failed) setFailed(failing);

  return failing;
}
