/** Channel statuses and requests as the API sends them, for tests. */
import type { FleetStatuses } from "@/integrations/channels/queries.ts";
import type {
  ChannelBriefing,
  ChannelRequest,
  ChannelStatus,
} from "@/integrations/channels/types.ts";

export function requestOf(
  fields: Partial<ChannelRequest> = {},
): ChannelRequest {
  return {
    id: "request-1",
    shipId: null,
    kind: "issue",
    reference: "PLAT-4",
    title: "Choose a limit",
    urgent: false,
    createdAt: "2026-12-01T09:00:00Z",
    ...fields,
  };
}

export function briefingOf(
  fields: Partial<ChannelBriefing> = {},
): ChannelBriefing {
  return {
    revision: 3,
    author: "Sable",
    updatedAt: "2026-12-02T09:00:00Z",
    headline: "The limit is holding",
    body: "",
    nextStep: "",
    phase: "started",
    generated: false,
    ...fields,
  };
}

/** A current, confirmed status that asks nothing. */
export function statusOf(fields: Partial<ChannelStatus> = {}): ChannelStatus {
  return {
    shipId: null,
    enabled: true,
    confirmed: true,
    baseRevision: null,
    issueReferences: [],
    freshness: "current",
    current: briefingOf(),
    actions: [],
    ...fields,
  };
}

/** A fleet's statuses, just read. */
export const readStatuses = (
  ...items: readonly ChannelStatus[]
): FleetStatuses => ({
  items,
  dataUpdatedAt: Date.now(),
  error: null,
  isFetched: true,
  isPending: false,
  refetch: () => null,
});
