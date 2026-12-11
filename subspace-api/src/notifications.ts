import { Effect, Schema, SchemaGetter } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { CurrentMember } from "./identity";
import { IssueSubscriptionState } from "./issue-contract";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { notificationTypes } from "./notification-types";
import { byKey, cursorAfter, cursorAnchor, page } from "./paging";
import { endpointErrors, problem } from "./problems";
import { Person, person } from "./projects";
import type { AuditActor } from "./stores/audit/contract";
import { type InitiativePolicy, waitingForInitiative } from "./stores/initiative-access/policy";
import type {
  NotificationReads,
  NotificationFilters,
  NotificationRow,
  NotificationStore,
  SubscriberRow,
} from "./stores/notifications/contract";
import { Notifications } from "./stores/notifications/contract";
import { dateTime, isUuid, PageQuery, pageOf, Ref, Timestamp, Uuid } from "./validation";

const NotificationType = Schema.Literals(notificationTypes);
const NotificationFrom = Schema.Literals(["people", "agents"]);
const Notification = Schema.Struct({
  id: Uuid,
  type: NotificationType,
  title: Schema.String,
  body: Schema.String,
  isRead: Schema.Boolean,
  createdAt: Timestamp,
  actionUrl: Schema.String,
  relatedEntityType: Schema.Literals(["Issue", "IssueComment"]),
  relatedEntityId: Uuid,
  issueId: Uuid,
  commentId: Schema.NullOr(Uuid),
  actorUserId: Schema.NullOr(Uuid),
  actorKind: Schema.NullOr(Schema.Literals(["human", "agent"])),
  changeId: Uuid,
});
const Subscription = Schema.Struct({
  issueId: Uuid,
  ...IssueSubscriptionState.fields,
});
export const NotificationFilterBody = Schema.Struct({
  types: Schema.optionalKey(Schema.NonEmptyArray(NotificationType)),
  from: Schema.optionalKey(NotificationFrom),
  important: Schema.optionalKey(Schema.Boolean),
});

export const NotificationQuery = Schema.Struct({
  ...PageQuery,
  unreadOnly: Schema.optional(Schema.Boolean),
  ...NotificationFilterBody.fields,
});

const FilterQuery = {
  ...NotificationFilterBody.fields,
  types: Schema.optional(
    Schema.ArrayEnsure(Schema.String).pipe(
      Schema.decodeTo(Schema.Array(Schema.String), {
        decode: SchemaGetter.transform((values: readonly string[]) =>
          values.flatMap((value) => value.split(",").map((type) => type.trim())),
        ),
        encode: SchemaGetter.passthrough(),
      }),
      Schema.decodeTo(Schema.NonEmptyArray(NotificationType)),
    ),
  ),
};

const UnreadCounts = Schema.Struct({
  total: Schema.Int,
  groups: Schema.Array(
    Schema.Struct({ type: NotificationType, from: NotificationFrom, count: Schema.Int }),
  ),
});

function dto(row: NotificationRow) {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body,
    isRead: Boolean(row.readAt),
    createdAt: dateTime(row.createdAt),
    actionUrl: row.commentId
      ? `/api/v1/issue-comments/${row.commentId}/location`
      : `/api/v1/issues/${row.issueId}`,
    relatedEntityType: row.commentId ? ("IssueComment" as const) : ("Issue" as const),
    relatedEntityId: row.commentId ?? row.issueId,
    issueId: row.issueId,
    commentId: row.commentId,
    actorUserId: row.actorUserId,
    actorKind: row.actorKind,
    changeId: row.changeId,
  };
}

/** The caller's inbox, newest first and paged by cursor. A scoped caller with no initiative waits. */
export function listNotificationsWith(
  store: NotificationReads,
  member: AuditActor,
  query: typeof NotificationQuery.Type,
) {
  return Effect.gen(function* () {
    const policy = yield* store.scope(member);
    if (policy?.waiting) return yield* Effect.fail(waitingForInitiative());
    const filter = {
      inbox: member.id,
      org: member.organisationId,
      unreadOnly: Boolean(query.unreadOnly),
      ...(query.types?.length && { types: [...new Set(query.types)].sort() }),
      ...(query.from && { from: query.from }),
      ...(query.important && { important: true }),
    };
    const anchor = yield* cursorAnchor(filter, query.cursor);
    let after;
    if (anchor !== undefined) {
      const [time, id, extra] = anchor.split(":");
      const createdAt = new Date(Number.MAX_SAFE_INTEGER - Number(time));
      if (
        !time ||
        !/^\d{16}$/u.test(time) ||
        !id ||
        !isUuid(id) ||
        extra !== undefined ||
        Number.isNaN(createdAt.valueOf())
      )
        return yield* Effect.fail(problem(400, "The cursor is invalid for these filters."));
      after = { createdAt, id };
    }
    const limit = query.limit ?? 50;
    const rows = yield* store.selectInbox(member, policy, filter, limit + 1, after);
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    const nextCursor = last
      ? cursorAfter(
          filter,
          `${String(Number.MAX_SAFE_INTEGER - last.createdAt.valueOf()).padStart(16, "0")}:${last.id}`,
        )
      : null;
    return { items: rows.slice(0, limit).map(dto), nextCursor };
  });
}

export function markNotificationWith(
  store: NotificationStore,
  member: AuditActor,
  id: string,
  read: boolean,
) {
  return store.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx.lockIssues(member.organisationId);
      const actor = yield* tx.currentScopedActor(member);
      const policy = yield* tx.scope(actor);
      const row = yield* tx.lockInboxItem(actor, id, policy);
      if (!row) return yield* Effect.fail(problem(404, "Notification not found."));
      if (Boolean(row.readAt) === read) return dto(row);
      const readAt = read ? new Date() : null;
      yield* tx.setReadAt(actor, id, readAt);
      yield* tx.audit(member, {
        action: read ? "notificationRead" : "notificationUnread",
        entityType: "IssueNotification",
        entityId: id,
        projectId: row.projectId,
        summary: "Changed notification read status.",
        changes: { issueId: row.issueId, isRead: read },
      });
      return dto({ ...row, readAt });
    }),
  );
}

export function markAllNotificationsWith(
  store: NotificationStore,
  member: AuditActor,
  filters: NotificationFilters = {},
) {
  return store.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx.lockIssues(member.organisationId);
      const actor = yield* tx.currentScopedActor(member);
      const policy = yield* tx.scope(actor);
      if (policy?.waiting) return yield* Effect.fail(waitingForInitiative());
      const rows = yield* tx.markAllRead(actor, policy, filters);
      for (const [projectId, items] of Map.groupBy(rows, (row) => row.projectId)) {
        yield* tx.audit(member, {
          action: "notificationsAllRead",
          entityType: "NotificationInbox",
          entityId: member.id,
          projectId,
          summary: "Marked inbox notifications read.",
          changes: { count: items.length },
        });
      }
      return { count: rows.length };
    }),
  );
}

/** The issue a reference names within the caller's scope; a missing issue and a hidden one look alike. */
function readIssue(
  store: Pick<NotificationReads, "lookupIssue">,
  actor: AuditActor,
  policy: InitiativePolicy | null,
  reference: string,
) {
  return Effect.flatMap(store.lookupIssue(actor, policy, reference), (row) =>
    row ? Effect.succeed(row) : Effect.fail(problem(404, "Issue not found.")),
  );
}

export function chooseSubscriptionWith(
  store: NotificationStore,
  member: AuditActor,
  reference: string,
  subscribed: boolean,
) {
  return store.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx.lockIssues(member.organisationId);
      const actor = yield* tx.currentScopedActor(member);
      const policy = yield* tx.scope(actor);
      const issue = yield* readIssue(tx, actor, policy, reference);
      const changed = yield* tx.subscribe(member, issue.id, subscribed);
      if (changed)
        yield* tx.audit(member, {
          action: "issueSubscriptionChanged",
          entityType: "IssueSubscription",
          entityId: `${issue.id}:${member.id}`,
          projectId: issue.projectId,
          summary: "Changed an issue subscription.",
          changes: { subscribed, explicitChoice: true },
        });
      return { issueId: issue.id, subscribed, explicitChoice: true };
    }),
  );
}

export function listSubscribersWith(
  store: NotificationReads,
  member: AuditActor,
  reference: string,
  query: { limit?: number; cursor?: string },
) {
  return Effect.gen(function* () {
    const policy = yield* store.scope(member);
    const issue = yield* readIssue(store, member, policy, reference);
    const rows = yield* store.selectSubscribers(member.organisationId, issue.id);
    const key = (user: SubscriberRow) => `${user.displayName.toLowerCase()}:${user.id}`;
    const result = yield* page(
      [...rows].sort(byKey(key)),
      { org: member.organisationId, subscribers: issue.id },
      key,
      query.limit,
      query.cursor,
    );
    return { ...result, items: result.items.map((user) => person(user)!) };
  });
}

export const listNotifications = (member: AuditActor, query: typeof NotificationQuery.Type) =>
  Effect.flatMap(Notifications, (store) => listNotificationsWith(store, member, query));

export const markNotification = (member: AuditActor, id: string, read: boolean) =>
  Effect.flatMap(Notifications, (store) => markNotificationWith(store, member, id, read));

export const markAllNotifications = (member: AuditActor, filters: NotificationFilters = {}) =>
  Effect.flatMap(Notifications, (store) => markAllNotificationsWith(store, member, filters));

export function unreadCountsWith(
  store: NotificationReads,
  member: AuditActor,
  filters: NotificationFilters,
) {
  return Effect.gen(function* () {
    const policy = yield* store.scope(member);
    if (policy?.waiting) return yield* Effect.fail(waitingForInitiative());
    const groups = yield* store.unreadCounts(member, policy, filters);
    return { total: groups.reduce((total, { count }) => total + count, 0), groups };
  });
}

export const chooseSubscription = (member: AuditActor, reference: string, subscribed: boolean) =>
  Effect.flatMap(Notifications, (store) =>
    chooseSubscriptionWith(store, member, reference, subscribed),
  );

export const listSubscribers = (
  member: AuditActor,
  reference: string,
  query: { limit?: number; cursor?: string },
) => Effect.flatMap(Notifications, (store) => listSubscribersWith(store, member, reference, query));

const notificationParams = { notificationId: Uuid };
const issueParams = { reference: Ref };

export const notificationsGroup = HttpApiGroup.make("notifications")
  .add(
    HttpApiEndpoint.get("notifications", "/notifications", {
      query: Schema.Struct({ ...NotificationQuery.fields, ...FilterQuery }),
      success: pageOf(Notification),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("unreadCounts", "/notifications/unread-counts", {
      query: FilterQuery,
      success: UnreadCounts,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("readAll", "/notifications/read-all", {
      // Keep the empty body as undefined when decoding the JSON payload.
      disableCodecs: true,
      payload: [NotificationFilterBody, Schema.Undefined.pipe(Schema.decodeTo(Schema.Void))],
      success: Schema.Struct({ count: Schema.Int }),
      error: endpointErrors,
    })
      .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
      .annotate(OpenApi.Transform, (operation) => ({
        ...operation,
        requestBody: { ...operation.requestBody, required: false },
      })),
    HttpApiEndpoint.post("read", "/notifications/:notificationId/read", {
      params: notificationParams,
      success: Notification,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("unread", "/notifications/:notificationId/unread", {
      params: notificationParams,
      success: Notification,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("subscribers", "/issues/:reference/subscribers", {
      params: issueParams,
      query: PageQuery,
      success: pageOf(Person),
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("subscribe", "/issues/:reference/subscription", {
      params: issueParams,
      payload: Schema.Struct({ subscribed: Schema.Boolean }),
      success: Subscription,
      error: endpointErrors,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const notificationHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof notificationsGroup>,
) =>
  handlers
    .handle("notifications", ({ query }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => listNotifications(member, query))),
    )
    .handle("unreadCounts", ({ query }) =>
      handleDb(
        Effect.gen(function* () {
          const member = yield* CurrentMember;
          const store = yield* Notifications;
          return yield* unreadCountsWith(store, member, query);
        }),
      ),
    )
    .handle("readAll", ({ payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => markAllNotifications(member, payload ?? {})),
      ),
    )
    .handle("read", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          markNotification(member, params.notificationId, true),
        ),
      ),
    )
    .handle("unread", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          markNotification(member, params.notificationId, false),
        ),
      ),
    )
    .handle("subscribers", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => listSubscribers(member, params.reference, query)),
      ),
    )
    .handle("subscribe", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          chooseSubscription(member, params.reference, payload.subscribed),
        ),
      ),
    );
