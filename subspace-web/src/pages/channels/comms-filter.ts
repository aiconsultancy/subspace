import type { FleetMessage } from "./use-comms.ts";

export type CommsKind = "all" | FleetMessage["kind"];

/** What the person chose to see in Comms. */
export interface CommsFilter {
  readonly kind: CommsKind;
  readonly unreadOnly: boolean;
}

export const unfiltered: CommsFilter = { kind: "all", unreadOnly: false };

export const isShown = (
  { kind, unreadOnly }: CommsFilter,
  message: FleetMessage,
) =>
  (kind === "all" || message.kind === kind) && (message.unread || !unreadOnly);
