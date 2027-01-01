import { Context, type Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { NotificationFrom } from "../../notification-types";
import type { InboxCursorAnchor } from "../../paging";
import type { issueNotifications, issues, users } from "../../schema";
import type { AuditActor, AuditFields } from "../audit/contract";
import type { InitiativeFailure, InitiativePolicy } from "../initiative-access/policy";

/** A failure of the database or of the caller's initiative scope. The notification policy reports it. */
export type NotificationStoreError = InitiativeFailure;

type Query<A> = Effect.Effect<A, NotificationStoreError>;

export type NotificationType = (typeof issueNotifications.$inferSelect)["type"];
export type NotificationFilters = {
  types?: readonly NotificationType[];
  from?: NotificationFrom;
  important?: boolean;
};
export type NotificationRow = typeof issueNotifications.$inferSelect & {
  recordIdentifier?: string | null;
  actorKind: "human" | "agent" | null;
};
export type UnreadGroup = { type: NotificationType; from: NotificationFrom; count: number };
export type IssueRow = typeof issues.$inferSelect;
export type SubscriberRow = typeof users.$inferSelect;

/** The reads each backend implements natively, against either its database or a transaction. */
export type NotificationReads = {
  /** The caller's scope; `null` when the organisation shows every initiative to them. */
  readonly scope: (actor: AuditActor) => Query<InitiativePolicy | null>;
  /** The caller's own inbox, narrowed to the projects, issues and documents the scope shows. */
  readonly selectInbox: (
    actor: AuditActor,
    policy: InitiativePolicy | null,
    filters: NotificationFilters & { unreadOnly?: boolean },
    limit: number,
    after?: InboxCursorAnchor,
  ) => Query<readonly NotificationRow[]>;
  readonly unreadCounts: (
    actor: AuditActor,
    policy: InitiativePolicy | null,
    filters: NotificationFilters,
  ) => Query<readonly UnreadGroup[]>;
  /** The issue a reference names, when the scope shows its project. */
  readonly lookupIssue: (
    actor: AuditActor,
    policy: InitiativePolicy | null,
    reference: string,
  ) => Query<IssueRow | undefined>;
  /** The active users who follow the issue, with their subscription scoped to the organisation. */
  readonly selectSubscribers: (
    organisationId: string,
    issueId: string,
  ) => Query<readonly SubscriberRow[]>;
};

/** The writes that must share a transaction with the audit row that records them. */
export type NotificationWrites = NotificationReads & {
  /** Keeps access and issue placement stable while allowing concurrent inbox and follow writes. */
  readonly guardAccess: (organisationId: string) => Query<void>;
  /** The caller as the write transaction sees them, when the organisation scopes initiatives. */
  readonly currentScopedActor: (actor: AuditActor) => Query<AuditActor>;
  /** Locks the caller's notification the scope shows for the rest of the transaction. */
  readonly lockInboxItem: (
    actor: AuditActor,
    id: string,
    policy: InitiativePolicy | null,
  ) => Query<NotificationRow | undefined>;
  readonly setReadAt: (actor: AuditActor, id: string, readAt: Date | null) => Query<void>;
  /** Marks matching unread notifications read, and returns the project of each. A document has none. */
  readonly markAllRead: (
    actor: AuditActor,
    policy: InitiativePolicy | null,
    filters: NotificationFilters,
  ) => Query<readonly { readonly projectId: string | null }[]>;
  /** Stores the caller's explicit choice, and reports whether it changed the stored subscription. */
  readonly subscribe: (actor: AuditActor, issueId: string, subscribed: boolean) => Query<boolean>;
  readonly audit: (actor: AuditActor, fields: AuditFields) => Query<unknown>;
};

/** A backend's notification store: reads on its database, and writes that run in one transaction. */
export type NotificationStore = NotificationReads & {
  readonly transaction: <A, E>(
    work: (writes: NotificationWrites) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | NotificationStoreError | SqlError>;
};

export class Notifications extends Context.Service<Notifications, NotificationStore>()(
  "subspace/Notifications",
) {}
