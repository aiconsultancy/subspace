import { linkOptions } from "@tanstack/react-router";

import { formatDate, readDate } from "@/lib/format/dates.ts";
import { requestKicker } from "@/pages/channels/requests.ts";
import { proposerOf } from "@/pages/decisions/wording.ts";
import { notificationLink } from "@/pages/inbox/notification-link.ts";

import type { UseQueryResult } from "@tanstack/react-query";
import type { Decision } from "@/integrations/decisions/types.ts";
import type { NotificationItem } from "@/integrations/notifications/types.ts";
import type { UserChoice } from "@/integrations/people/types.ts";
import type { FleetRequest } from "@/pages/channels/use-channels.ts";

/** How each kind is shown, and the page that lists them all. */
export const needKinds = {
  decision: {
    icon: "decisions",
    label: "Decision",
    many: "decisions",
    all: linkOptions({ to: "/decisions", search: { assignedToMe: true } }),
  },
  mention: {
    icon: "inbox",
    label: "Mention",
    many: "mentions",
    all: linkOptions({
      to: "/inbox",
      search: {
        view: undefined,
        from: undefined,
        important: undefined,
        types: "mentioned",
      },
    }),
  },
  request: {
    icon: "channels",
    label: "Fleet request",
    many: "fleet requests",
    all: linkOptions({ to: "/channels/comms", search: {} }),
  },
  access: {
    icon: "access",
    label: "Awaiting access",
    many: "people awaiting access",
    all: linkOptions({ to: "/admin/people", search: {} }),
  },
} as const;

export type NeedKind = keyof typeof needKinds;

function requestLink({ fleet, channel }: FleetRequest) {
  return linkOptions({
    to: "/channels/$fleet/$channel",
    params: { fleet: fleet.id, channel: channel.id },
  });
}

type NeedLink =
  | (typeof needKinds)[NeedKind]["all"]
  | ReturnType<typeof requestLink>
  | NonNullable<ReturnType<typeof notificationLink>>;

/** One thing that waits for the person, as a row shows it. */
export interface Need {
  readonly key: string;
  readonly kind: NeedKind;
  /** After the kind: what is asked, or the record's key. */
  readonly about?: string | undefined;
  readonly title: string;
  readonly detail: string;
  /** When it was asked; for a person awaiting access, when they were last active. */
  readonly at: string | null;
  readonly urgent?: boolean;
  /** Where it is dealt with. */
  readonly link: NeedLink;
  /** What a mention came in; opening the row marks it as read. */
  readonly notification?: NotificationItem;
}

/** A decision assigned to the person. A fleet may also ask for it, and call it urgent. */
export function decisionNeed(decision: Decision, urgent: boolean): Need {
  const { id: key, identifier: about, title, createdAt: at } = decision;

  return {
    key,
    kind: "decision",
    about: urgent ? `Urgent · ${about}` : about,
    urgent,
    title,
    detail: proposerOf(decision),
    at,
    link: linkOptions({
      to: "/decisions/$decisionId",
      params: { decisionId: about },
      hash: "",
    }),
  };
}

/** A document's mention leads to the Inbox, because the app has no page for its comments. */
export function mentionNeed(item: NotificationItem, key?: string): Need {
  return {
    key: item.id,
    kind: "mention",
    about: key,
    title: item.title,
    detail: item.body,
    at: item.createdAt,
    link: notificationLink(item, key) ?? needKinds.mention.all,
    notification: item,
  };
}

/** Opens the channel that asks, as in Comms. */
export function requestNeed(asked: FleetRequest): Need {
  const { fleet, request } = asked;
  const { name, officer } = asked.channel;

  return {
    key: `${fleet.id}:${request.id}`,
    kind: "request",
    about: requestKicker(request),
    urgent: request.urgent,
    title: request.title,
    detail: officer === null ? name : `${name} · ${officer}`,
    at: request.createdAt,
    link: requestLink(asked),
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

/** Urgent first, then the newest. */
function compareNeeds(left: Need, right: Need) {
  const time = ({ at }: Need) => readDate(at)?.getTime() ?? 0;

  return (
    Number(right.urgent ?? false) - Number(left.urgent ?? false) ||
    time(right) - time(left) ||
    left.key.localeCompare(right.key)
  );
}

/** One kind of need, and the read it comes from. */
export interface NeedSource {
  readonly kind: NeedKind;
  readonly needs: readonly Need[];
  /** The API has more than it sent. */
  readonly more: boolean;
  readonly read: Pick<
    UseQueryResult,
    "data" | "isFetched" | "isRefetchError"
  > & { readonly refetch: () => unknown };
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
