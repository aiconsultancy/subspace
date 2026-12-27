import { formatDate, readDate } from "@/lib/format/dates.ts";
import { proposerOf } from "@/pages/decisions/wording.ts";

import type { UseQueryResult } from "@tanstack/react-query";
import type { LinkProps } from "@tanstack/react-router";
import type { IconName } from "@/components/patterns/Icon.tsx";
import type { Decision } from "@/integrations/decisions/types.ts";
import type { NotificationItem } from "@/integrations/notifications/types.ts";
import type { UserChoice } from "@/integrations/people/types.ts";

interface NeedLink {
  readonly to: NonNullable<LinkProps["to"]>;
  readonly params?: Readonly<Record<string, string>>;
  readonly search?: Readonly<Record<string, unknown>>;
  readonly hash?: string;
}

export type NeedKind = "access" | "decision" | "mention";

interface KindWording {
  readonly icon: IconName;
  readonly label: string;
  readonly many: string;
  /** The page that lists them all. */
  readonly all: NeedLink;
}

export const needKinds: Readonly<Record<NeedKind, KindWording>> = {
  decision: {
    icon: "decisions",
    label: "Decision",
    many: "decisions",
    all: { to: "/decisions", search: { assignedToMe: true } },
  },
  mention: {
    icon: "inbox",
    label: "Mention",
    many: "mentions",
    all: { to: "/inbox", search: { types: "mentioned" } },
  },
  access: {
    icon: "people",
    label: "Awaiting access",
    many: "people awaiting access",
    all: { to: "/admin/people" },
  },
};

/** One thing that waits for the person, as a row shows it. */
export interface Need {
  readonly key: string;
  readonly kind: NeedKind;
  /** After the kind: the record's key. */
  readonly about?: string | undefined;
  readonly title: string;
  readonly detail: string;
  /** When it was asked; for a person awaiting access, when they were last active. */
  readonly at: string | null;
  /** Where it is dealt with. */
  readonly link: NeedLink;
  /** What a mention came in; opening the row marks it as read. */
  readonly notification?: NotificationItem;
}

export function decisionNeed(decision: Decision): Need {
  const { id: key, identifier: about, title, createdAt: at } = decision;

  return {
    key,
    kind: "decision",
    about,
    title,
    detail: proposerOf(decision),
    at,
    link: { to: "/decisions/$decisionId", params: { decisionId: about } },
  };
}

/** The comment, by its record's key or ID; the Inbox for a document's, which has no page here. */
function mentionLink(item: NotificationItem, key?: string): NeedLink {
  const { commentId, decisionId, issueId } = item;
  const hash = commentId === null ? "" : `comment-${commentId}`;

  if (decisionId !== null)
    return {
      to: "/decisions/$decisionId",
      params: { decisionId: key ?? decisionId },
      hash,
    };

  return issueId === null
    ? needKinds.mention.all
    : { to: "/issues/$issueKey", params: { issueKey: key ?? issueId }, hash };
}

export function mentionNeed(item: NotificationItem, key?: string): Need {
  return {
    key: item.id,
    kind: "mention",
    about: key,
    title: item.title,
    detail: item.body,
    at: item.createdAt,
    link: mentionLink(item, key),
    notification: item,
  };
}

export function accessNeed(person: UserChoice): Need {
  const at = person.lastActiveAt ?? null;

  return {
    key: person.id,
    kind: "access",
    title: person.displayName,
    detail:
      at === null
        ? "Not active yet"
        : `Last active ${formatDate(at, "datetime")}`,
    at,
    link: needKinds.access.all,
  };
}

/** Newest first. */
function compareNeeds(left: Need, right: Need) {
  const time = ({ at }: Need) => readDate(at)?.getTime() ?? 0;

  return time(right) - time(left) || left.key.localeCompare(right.key);
}

/** One kind of need, and the read it comes from. */
export interface NeedSource {
  readonly kind: NeedKind;
  readonly needs: readonly Need[];
  /** The API has more than it sent. */
  readonly more: boolean;
  readonly read: Pick<
    UseQueryResult,
    "data" | "isFetchedAfterMount" | "isRefetchError" | "refetch"
  >;
}

/** More of one kind than this are left to the page that lists them all. */
const rowsPerKind = 5;

/** The one list, and the kinds that have more than its rows. */
export function listNeeds(sources: readonly Omit<NeedSource, "read">[]) {
  return {
    rows: sources
      .flatMap(({ needs }) =>
        needs.toSorted(compareNeeds).slice(0, rowsPerKind),
      )
      .toSorted(compareNeeds),
    rest: sources.flatMap(({ kind, needs, more }) =>
      more || needs.length > rowsPerKind ? [needKinds[kind]] : [],
    ),
  };
}

const list = new Intl.ListFormat("en-GB");

/** "decisions, mentions and people awaiting access" */
export function describeKinds(sources: readonly NeedSource[]) {
  return list.format(sources.map(({ kind }) => needKinds[kind].many));
}
