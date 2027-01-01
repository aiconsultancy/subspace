import { Effect, Schema } from "effect";
import { channelRequestCounts } from "../channel-status";
import type { Member } from "../identity";
import { unreadCountsWith, UnreadCounts } from "../notifications";
import type { NotificationReads } from "../stores/notifications/contract";
import { Uuid } from "../validation";

export const InboxNotice = Schema.Struct({ organisationId: Uuid, inboxUserId: Uuid });
export const FleetNotice = Schema.Struct({ organisationId: Uuid, fleetId: Uuid });
export const FleetCount = Schema.Struct({ fleetId: Uuid, count: Schema.Int });

export type BadgeUpdate =
  | { event: "notificationsChanged"; inboxUserId: string; data: null }
  | { event: "channelStatusChanged"; fleetId: string; data: null };

/** `resumed`: the client has lost no event since the position that it sent. Any object fits this. */
export const Ready = Schema.Struct({
  badges: Schema.optionalKey(Schema.Literal(true)),
  resumed: Schema.optionalKey(Schema.Literal(true)),
});
export const BadgeData = Schema.Union([UnreadCounts, FleetCount, Ready]);

export type LiveMessage = { readonly event: string; readonly data: unknown };

/** Read server-side, never forward a database notification as the badge value. */
export function badgeEvent(member: Member, store: NotificationReads, update: BadgeUpdate) {
  return Effect.gen(function* () {
    const data =
      update.event === "notificationsChanged"
        ? yield* unreadCountsWith(store, member, {})
        : (yield* channelRequestCounts(member, update.fleetId)).items[0];
    return data ? { event: update.event, data } : null;
  });
}
