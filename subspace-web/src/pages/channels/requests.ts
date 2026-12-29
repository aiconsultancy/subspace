import { isRefKey } from "@/lib/refs/ref-pattern.ts";

import type {
  ChannelRequest,
  ChannelStatus,
} from "@/integrations/channels/types.ts";

/** Urgent first, then the longest waiting. */
export function compareRequests(left: ChannelRequest, right: ChannelRequest) {
  return (
    Number(right.urgent) - Number(left.urgent) ||
    left.createdAt.localeCompare(right.createdAt) ||
    left.id.localeCompare(right.id)
  );
}

/**
 * What these channels need from the person, in order. A request shows on
 * its ship and on Starbase under one ID, and counts once. Requests can arrive
 * before the first briefing.
 */
export function openRequests(statuses: readonly ChannelStatus[]) {
  const byId = new Map(
    statuses
      .flatMap((status) => status.actions)
      .map((request) => [request.id, request]),
  );

  return [...byId.values()].toSorted(compareRequests);
}

/** "1 request" or "3 requests". */
export function requestCount(count: number) {
  return `${count} ${count === 1 ? "request" : "requests"}`;
}

const pullRequestActions = { review: "Review", merge: "Merge" };

const tags: Partial<Record<string, string>> = {
  decision: "Your decision",
  review: `${pullRequestActions.review} requested`,
  merge: `${pullRequestActions.merge} requested`,
  approval: "Approval requested",
  question: "Your answer",
};

/** What is asked, and about what: "Your decision · D-00042-PLAT". */
export function requestKicker({ kind, reference, urgent }: ChannelRequest) {
  const tag = urgent ? "Urgent" : (tags[kind] ?? "Needs you");

  return `${tag} · ${reference}`;
}

/** A question or approval answered in the channel itself, not on a page. */
export function answeredInChannel({ kind, reference }: ChannelRequest) {
  return (
    reference === "channel" && (kind === "question" || kind === "approval")
  );
}

/** Status only needs the action to distinguish review and merge on the same PR. */
export function requestSubject(request: ChannelRequest) {
  if (answeredInChannel(request)) return "In channel";

  const { kind, reference } = request;

  return kind === "review" || kind === "merge"
    ? `${pullRequestActions[kind]} · ${reference}`
    : reference;
}

export interface RequestTarget {
  readonly kind: "decision" | "issue" | "pullRequest";
  readonly key: string;
}

/** The kind of record each kind of request is about. */
const targetKinds: Partial<Record<string, RequestTarget["kind"]>> = {
  decision: "decision",
  merge: "pullRequest",
  review: "pullRequest",
  approval: "issue",
  issue: "issue",
  question: "issue",
};

/**
 * Where a request opens, or null when its reference is not one its kind
 * can have. The reference is parsed, so no request can bring its own link.
 */
export function requestTarget({
  kind,
  reference,
}: ChannelRequest): RequestTarget | null {
  const target = targetKinds[kind];

  return target !== undefined && isRefKey(target, reference)
    ? { kind: target, key: reference }
    : null;
}
