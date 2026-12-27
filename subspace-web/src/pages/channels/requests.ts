import { pullRequestUrl } from "@/lib/refs/pull-request.ts";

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
 * its ship and on Starbase under one ID, and counts once. A channel whose
 * status is off asks nothing.
 */
export function openRequests(statuses: readonly ChannelStatus[]) {
  const byId = new Map(
    statuses
      .filter((status) => status.enabled)
      .flatMap((status) => status.actions)
      .map((request) => [request.id, request]),
  );

  return [...byId.values()].toSorted(compareRequests);
}

/** "1 request" or "3 requests". */
export function requestCount(count: number) {
  return `${count} ${count === 1 ? "request" : "requests"}`;
}

const tags: Partial<Record<string, string>> = {
  decision: "Your decision",
  review: "Review requested",
  merge: "Merge requested",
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

const issueKey = /^[A-Z][A-Z0-9]{1,9}-[1-9]\d{0,9}$/u;
const decisionKey = /^D-\d{5,10}-[A-Z][A-Z0-9]{1,9}$/u;

export type RequestTarget =
  | { readonly kind: "decision" | "issue"; readonly key: string }
  | { readonly kind: "pullRequest"; readonly url: string };

/**
 * Where a request opens, or null when its reference is not one its kind
 * can have. The reference is parsed, so no request can bring its own link.
 */
export function requestTarget({
  kind,
  reference,
}: ChannelRequest): RequestTarget | null {
  switch (kind) {
    case "decision": {
      return decisionKey.test(reference) ? { kind, key: reference } : null;
    }

    case "merge":
    case "review": {
      const url = pullRequestUrl(reference);

      return url === null ? null : { kind: "pullRequest", url };
    }

    case "approval":
    case "issue":
    case "question": {
      return issueKey.test(reference)
        ? { kind: "issue", key: reference }
        : null;
    }

    default: {
      return null;
    }
  }
}
