import { DecisionChangeEvent } from "./decision-activity";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Context, Effect, Layer, Option, Queue, Schedule, Schema, Stream } from "effect";
import type { Result } from "effect/Result";
import { HttpServerResponse } from "effect/http";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { type Config } from "./config";
import { type Database } from "./db";
import { onBackend, SelectedDatabase } from "./db/selected";
import { sqliteReadSnapshot, type SqliteDatabase } from "./db/sqlite";
import * as sqlite from "./db/sqlite-schema";
import { CurrentMember, isAdministrator, type Member } from "./identity";
import {
  currentInitiativeActor,
  type InitiativePolicy,
  initiativeMode,
  loadInitiativePolicy,
  readableProjectIds,
} from "./initiative-policy";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, problem, TooManyRequests } from "./problems";
import { issues, projects } from "./schema";
import { readableDocumentExists } from "./stores/documents/access";
import { readMyFleets } from "./stores/fleet-access";
import { postgresRows, sqliteRows } from "./stores/fleet-reads/queries";
import {
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "./stores/initiative-access/sqlite";
import { NullableString, Ref, Timestamp, Uuid } from "./validation";
import { Version } from "./initiative-contract";
import { DocumentChangeEvent, DocumentChangeNotice } from "./updates/document-change";
import { ProjectEvidenceChange, ProjectEvidenceNotice } from "./updates/project-evidence";
import { shareWaitingReads } from "./updates/waiting-reads";
import { resolveProjectReferences } from "./updates/project-references";

import { type NotificationReads, Notifications } from "./stores/notifications/contract";
import {
  BadgeData,
  badgeEvent,
  type BadgeUpdate,
  InboxNotice,
  FleetNotice,
} from "./updates/badges";

const Change = Schema.Struct({
  projectKey: Ref,
  issueId: Uuid,
  identifier: Ref,
  parentIdentifier: NullableString,
  version: Version,
  action: Schema.String,
  auditId: Schema.optional(NullableString),
  actorType: Schema.Literals(["human", "integration", "agent"]),
  occurredAt: Timestamp,
});
const Notification = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ organisationId: Uuid, accessChanged: Schema.Literal(true) }),
    Schema.Struct({
      organisationId: Uuid,
      projectId: Uuid,
      ...Change.fields,
    }),
    Schema.Struct({ organisationId: Uuid, ...DecisionChangeEvent.fields }),
    InboxNotice,
    FleetNotice,
    ProjectEvidenceNotice,
    DocumentChangeNotice,
  ]),
);
const decodeNotification = Schema.decodeUnknownOption(Notification);
const queueCapacity = 64;
type Db = (typeof Database)["Service"];
type Mode = "organisation" | "scoped";

export type IssueChange = typeof Change.Type;
type DecisionChange = typeof DecisionChangeEvent.Type;
type IssueUpdate = {
  event: "issueChanged";
  projectId: string;
  data: IssueChange;
};
type DecisionUpdate = { event: "decisionChanged"; projectId: string; data: DecisionChange };
type EvidenceChange = typeof ProjectEvidenceChange.Type;
type EvidenceUpdate = {
  event: "projectEvidenceChanged";
  projectId: string;
  trackerProjectId: string;
  data: EvidenceChange;
};
type DocumentChange = typeof DocumentChangeEvent.Type;
/** A document belongs to no project's stream. Everyone who can read it gets its changes. */
type DocumentUpdate = { event: "documentChanged"; data: DocumentChange };
type StreamEvent = BadgeUpdate | IssueUpdate | DecisionUpdate | EvidenceUpdate | DocumentUpdate;
export type Update = StreamEvent | "accessChanged";

function decodeUpdate(payload: string): { organisationId: string; update: Update } | undefined {
  const decoded = decodeNotification(payload);
  if (Option.isNone(decoded)) return;
  const { organisationId, ...data } = decoded.value;
  if ("inboxUserId" in data)
    return {
      organisationId,
      update: { event: "notificationsChanged", inboxUserId: data.inboxUserId, data: null },
    };
  if ("fleetId" in data)
    return {
      organisationId,
      update: { event: "channelStatusChanged", fleetId: data.fleetId, data: null },
    };
  if ("accessChanged" in data) return { organisationId, update: "accessChanged" };
  if ("evidenceProjectKey" in data) {
    return {
      organisationId,
      update: {
        event: "projectEvidenceChanged",
        projectId: data.projectId,
        trackerProjectId: data.trackerProjectId,
        data: { projectKey: data.evidenceProjectKey },
      },
    };
  }
  if ("documentId" in data) return { organisationId, update: { event: "documentChanged", data } };
  if ("decisionId" in data)
    return {
      organisationId,
      update: { event: "decisionChanged", projectId: data.projectId, data },
    };
  const { projectId, ...issue } = data;
  return {
    organisationId,
    update: { event: "issueChanged", projectId, data: issue },
  };
}

const concerns = (projects: ReadonlySet<string>, update: StreamEvent) =>
  update.event === "documentChanged" || ("projectId" in update && projects.has(update.projectId));

export type Subscriber = {
  organisationId: string;
  memberId: string;
  projects?: ReadonlySet<string>;
  accessRevision: number;
  badges?: boolean;
  operated?: Set<string>;
  queue: Queue.Queue<Update, import("effect/Cause").Done>;
};

/** Opens the backend's issue change notifications as a scoped payload stream. */
export class IssueChangeSource extends Context.Service<
  IssueChangeSource,
  {
    readonly open: () => Effect.Effect<
      Stream.Stream<string, unknown>,
      unknown,
      import("effect/Scope").Scope
    >;
  }
>()("subspace/IssueChangeSource") {}

export class UpdateHub extends Context.Service<
  UpdateHub,
  {
    subscribe: (subscriber: Subscriber) => "offline" | "full" | "accepted";
    remove: (subscriber: Subscriber) => void;
    readEvent: (
      event: StreamEvent,
      authority: string,
      read: ReturnType<typeof eventAccess>,
    ) => ReturnType<typeof eventAccess>;
  }
>()("subspace/UpdateHub") {}

function enqueue(subscriber: Subscriber, update: Update) {
  // Closing drops queued changes and lets a lagging client reload its current access.
  if (!Queue.offerUnsafe(subscriber.queue, update)) Queue.shutdownUnsafe(subscriber.queue);
}

function accepts(subscriber: Subscriber, update: Update) {
  if (update === "accessChanged") return true;
  if (update.event === "notificationsChanged")
    return subscriber.badges && subscriber.memberId === update.inboxUserId;
  if (update.event === "channelStatusChanged")
    return subscriber.badges && (!subscriber.operated || subscriber.operated.has(update.fleetId));
  // Admission has not resolved project references yet. Delivery checks the resolved set.
  return !subscriber.projects || concerns(subscriber.projects, update);
}

export function updateHubLayer(limits: Config["updates"]) {
  return Layer.effect(
    UpdateHub,
    Effect.gen(function* () {
      const source = yield* IssueChangeSource;
      const subscribers = new Set<Subscriber>();
      let online = false;
      const listen = Effect.gen(function* () {
        const changes = yield* source.open();
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            online = true;
          }),
          () =>
            Effect.sync(() => {
              online = false;
              for (const subscriber of subscribers) Queue.shutdownUnsafe(subscriber.queue);
            }),
        );
        yield* Stream.runForEach(changes, (payload) =>
          Effect.sync(() => {
            const notice = decodeUpdate(payload);
            if (!notice) return;
            const { organisationId, update } = notice;
            for (const subscriber of subscribers) {
              if (subscriber.organisationId !== organisationId || !accepts(subscriber, update))
                continue;
              if (update === "accessChanged") subscriber.accessRevision++;
              enqueue(subscriber, update);
            }
          }),
        );
      });
      yield* Effect.scoped(listen).pipe(
        Effect.catch(() => Effect.logWarning("The issue update listener disconnected.")),
        Effect.repeat(Schedule.spaced("1 second")),
        Effect.forkScoped,
      );
      return {
        readEvent: shareWaitingReads(),
        subscribe(subscriber) {
          if (!online) return "offline";
          if (subscribers.size >= limits.total) return "full";
          let active = 0;
          for (const current of subscribers) {
            if (current.memberId === subscriber.memberId && ++active >= limits.perUser)
              return "full";
          }
          subscribers.add(subscriber);
          return "accepted";
        },
        remove(subscriber) {
          subscribers.delete(subscriber);
          Queue.shutdownUnsafe(subscriber.queue);
        },
      };
    }),
  );
}

export const updatesGroup = HttpApiGroup.make("updates")
  .add(
    HttpApiEndpoint.get("subscribe", "/updates", {
      query: {
        badges: Schema.optional(Schema.Literal("true")),
        project: Schema.optional(Schema.Array(Ref).check(Schema.isMaxLength(64))),
      },
      success: HttpApiSchema.StreamSse({
        data: Schema.NullOr(
          Schema.Union([
            Change,
            DecisionChangeEvent,
            ProjectEvidenceChange,
            DocumentChangeEvent,
            BadgeData,
          ]),
        ),
        keepAlive: "15 seconds",
      }),
      error: [...endpointErrors, TooManyRequests],
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export type Access = {
  readonly mode: Mode;
  readonly isAdmin: boolean;
  readonly fingerprint: string;
  readonly operated?: Set<string>;
  readonly actor?: Member;
  readonly projects: ReadonlySet<string>;
  readonly readableProjects: ReadonlySet<string>;
  readonly data: IssueChange | DecisionChange | EvidenceChange | DocumentChange | null;
  readonly externalVersion?: string | number;
};

const operatedIds = (fleets: MyFleets) =>
  new Set(fleets.items.filter((item) => item.role !== "observer").map((item) => item.id));

type MyFleets = Effect.Success<ReturnType<typeof readMyFleets>>;

function organisationAccess(
  actor: Member,
  fleets: MyFleets,
  requested: ReadonlySet<string>,
  update?: Update,
): Access {
  return {
    mode: "organisation",
    isAdmin: true,
    actor,
    operated: operatedIds(fleets),
    fingerprint: JSON.stringify(["organisation", fleets]),
    projects: requested,
    readableProjects: requested,
    data: update && update !== "accessChanged" ? update.data : null,
  };
}

function scopedAccess<E, R>(
  actor: Member,
  policy: Pick<InitiativePolicy, "grants" | "projectGrants">,
  readable: readonly string[],
  fleets: MyFleets,
  requested: ReadonlySet<string>,
  update: Update | undefined,
  visibleUpdate: (
    update: IssueUpdate,
    visible: string[],
  ) => Effect.Effect<IssueChange | null, E, R>,
  documentVisible: (documentId: string) => Effect.Effect<boolean, E, R>,
): Effect.Effect<Access, E, R> {
  return Effect.gen(function* () {
    const ids = [...readable].sort();
    const readableProjects = new Set(ids);
    const admin = isAdministrator(actor);
    const grants = [...policy.grants.entries()].sort(([left], [right]) =>
      left.localeCompare(right),
    );
    const direct = [...policy.projectGrants.entries()].sort(([left], [right]) =>
      left.localeCompare(right),
    );
    const allowed = new Set(ids.filter((id) => requested.has(id)));
    let data: Access["data"] = null;
    if (update && update !== "accessChanged" && concerns(allowed, update)) {
      switch (update.event) {
        case "decisionChanged":
          data = update.data;
          break;
        case "issueChanged":
          data = admin ? update.data : yield* visibleUpdate(update, ids);
          break;
        case "projectEvidenceChanged":
          // A subscriber who cannot see the tracker cannot see its changes either.
          if (readableProjects.has(update.trackerProjectId)) data = update.data;
          break;
        case "documentChanged":
          if (admin || (yield* documentVisible(update.data.documentId))) data = update.data;
          break;
      }
    }
    const access: Access = {
      mode: "scoped",
      isAdmin: admin,
      actor,
      operated: operatedIds(fleets),
      fingerprint: JSON.stringify(["scoped", actor.role, grants, direct, ids, fleets]),
      projects: allowed,
      readableProjects,
      data,
    };
    return access;
  });
}

function postgresStreamAccess(
  db: Db,
  member: Member,
  selection: ProjectSelection,
  update?: Update,
) {
  return db.transaction(
    (tx) =>
      Effect.gen(function* () {
        const mode = yield* initiativeMode(tx, member);
        const actor = yield* currentInitiativeActor(tx, member);
        const policy =
          mode === "scoped" ? yield* loadInitiativePolicy(tx, actor, undefined, mode) : null;
        const requested = yield* selectedProjects(postgresRows(tx), actor, policy, selection);
        const fleets = yield* readMyFleets(postgresRows(tx), actor);
        if (!policy) return organisationAccess(actor, fleets, requested, update);
        const rows = yield* tx
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(
              eq(projects.organisationId, member.organisationId),
              isNull(projects.archivedAt),
              isAdministrator(actor)
                ? undefined
                : inArray(projects.id, readableProjectIds(actor, policy)),
            ),
          );
        return yield* scopedAccess(
          actor,
          policy,
          rows.map(({ id }) => id),
          fleets,
          requested,
          update,
          (change, visible) =>
            visiblePostgresUpdate(
              tx,
              actor.organisationId,
              isAdministrator(actor),
              change,
              visible,
            ),
          (documentId) =>
            tx
              .execute(
                sql`select 1 where ${readableDocumentExists.postgres(actor, policy, sql`${documentId}`)}`,
                "objects",
              )
              .pipe(Effect.map((found) => found.length > 0)),
        );
      }),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

function sqliteSnapshotVersion(
  tx: Pick<SqliteDatabase, "all">,
  organisationId: string,
  accessRevision: (organisationId: string) => number,
) {
  return tx
    .all<{ data_version: number }>(sql`pragma data_version`)
    .pipe(Effect.map(([row]) => `${row?.data_version ?? 0}:${accessRevision(organisationId)}`));
}

function sqliteStreamAccess(
  db: SqliteDatabase,
  accessRevision: (organisationId: string) => number,
  member: Member,
  selection: ProjectSelection,
  update?: Update,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      Effect.gen(function* () {
        const reads = sqliteInitiativeAuthorisation(tx);
        const mode = yield* reads.mode(member);
        const actor = yield* reads.currentActor(member);
        const policy = mode === "scoped" ? yield* reads.load(actor, undefined, mode) : null;
        const requested = yield* selectedProjects(sqliteRows(tx), actor, policy, selection);
        const fleets = yield* readMyFleets(sqliteRows(tx), actor);
        if (!policy) {
          const externalVersion = yield* sqliteSnapshotVersion(
            tx,
            member.organisationId,
            accessRevision,
          );
          return { ...organisationAccess(actor, fleets, requested, update), externalVersion };
        }
        const rows = yield* tx
          .select({ id: sqlite.projects.id })
          .from(sqlite.projects)
          .where(
            and(
              eq(sqlite.projects.organisationId, member.organisationId),
              isNull(sqlite.projects.archivedAt),
              isAdministrator(actor)
                ? undefined
                : inArray(sqlite.projects.id, readableProjectIdsSqlite(actor, policy)),
            ),
          );
        const access = yield* scopedAccess(
          actor,
          policy,
          rows.map(({ id }) => id),
          fleets,
          requested,
          update,
          (change, visible) =>
            visibleSqliteUpdate(tx, actor.organisationId, isAdministrator(actor), change, visible),
          (documentId) =>
            tx
              .all(
                sql`select 1 where ${readableDocumentExists.sqlite(actor, policy, sql`${documentId}`)}`,
              )
              .pipe(Effect.map((found) => found.length > 0)),
        );
        const externalVersion = yield* sqliteSnapshotVersion(
          tx,
          member.organisationId,
          accessRevision,
        );
        return { ...access, externalVersion };
      }),
    ),
  );
}

type ProjectSelection = ReadonlySet<string> | { readonly references: readonly string[] };

function selectedProjects(
  read: Parameters<typeof resolveProjectReferences>[0],
  actor: Member,
  policy: InitiativePolicy | null,
  selection: ProjectSelection,
) {
  return "references" in selection
    ? resolveProjectReferences(
        read,
        actor.organisationId,
        isAdministrator(actor) ? null : policy,
        selection.references,
      )
    : Effect.succeed(selection);
}

/** The live access of a stream's requested projects, read from the selected database's snapshot. */
export function streamAccess(member: Member, requested: ProjectSelection, update?: Update) {
  return onBackend({
    postgres: (db) => postgresStreamAccess(db, member, requested, update),
    sqlite: ({ db, accessRevision }) =>
      sqliteStreamAccess(db, accessRevision, member, requested, update),
  });
}

type EventAccess<E> = Access & { readonly badge?: Result<string | null, E> };

function eventAccess(member: Member, store: NotificationReads, update: StreamEvent) {
  return Effect.gen(function* () {
    // All subscribers can use this snapshot. Each applies its own project selection afterwards.
    const projects = new Set("projectId" in update ? [update.projectId] : []);
    const access = yield* streamAccess(member, projects, update);
    if (!access.actor) return access;
    if (
      (update.event === "notificationsChanged" && update.inboxUserId === member.id) ||
      (update.event === "channelStatusChanged" && access.operated?.has(update.fleetId))
    ) {
      // A subscriber with a changed fingerprint sends an access notice even if the badge read fails.
      const badge = yield* Effect.result(badgeEvent(access.actor, store, update));
      return { ...access, badge };
    }
    return access;
  });
}

function visiblePostgresUpdate(
  db: Db,
  organisationId: string,
  admin: boolean,
  update: IssueUpdate,
  visible: string[],
) {
  return Effect.gen(function* () {
    if (admin) return update.data;
    const [row] = yield* db
      .select({ id: issues.id, parentId: issues.parentId })
      .from(issues)
      .where(
        and(
          eq(issues.organisationId, organisationId),
          eq(issues.id, update.data.issueId),
          eq(issues.projectId, update.projectId),
        ),
      );
    if (!row) return null;
    if (!row.parentId || !update.data.parentIdentifier)
      return { ...update.data, parentIdentifier: null };
    const [parent] = yield* db
      .select({ identifier: issues.identifier })
      .from(issues)
      .where(
        and(
          eq(issues.organisationId, organisationId),
          eq(issues.id, row.parentId),
          inArray(issues.projectId, visible),
        ),
      );
    return { ...update.data, parentIdentifier: parent?.identifier ?? null };
  });
}

function visibleSqliteUpdate(
  db: Pick<SqliteDatabase, "select">,
  organisationId: string,
  admin: boolean,
  update: IssueUpdate,
  visible: string[],
) {
  return Effect.gen(function* () {
    if (admin) return update.data;
    const [row] = yield* db
      .select({ id: sqlite.issues.id, parentId: sqlite.issues.parentId })
      .from(sqlite.issues)
      .where(
        and(
          eq(sqlite.issues.organisationId, organisationId),
          eq(sqlite.issues.id, update.data.issueId),
          eq(sqlite.issues.projectId, update.projectId),
        ),
      );
    if (!row) return null;
    if (!row.parentId || !update.data.parentIdentifier)
      return { ...update.data, parentIdentifier: null };
    const [parent] = yield* db
      .select({ identifier: sqlite.issues.identifier })
      .from(sqlite.issues)
      .where(
        and(
          eq(sqlite.issues.organisationId, organisationId),
          eq(sqlite.issues.id, row.parentId),
          inArray(sqlite.issues.projectId, visible),
        ),
      );
    return { ...update.data, parentIdentifier: parent?.identifier ?? null };
  });
}

export type ResolvedIssue = {
  readonly data: IssueChange | null;
  readonly externalVersion?: string | number;
};

export function visibleIssueOnBackend(
  organisationId: string,
  admin: boolean,
  update: IssueUpdate,
  visible: string[],
) {
  return onBackend({
    postgres: (db) =>
      visiblePostgresUpdate(db, organisationId, admin, update, visible).pipe(
        Effect.map((data): ResolvedIssue => ({ data })),
      ),
    sqlite: ({ db, accessRevision }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          Effect.gen(function* () {
            const data = yield* visibleSqliteUpdate(tx, organisationId, admin, update, visible);
            const externalVersion = yield* sqliteSnapshotVersion(
              tx,
              organisationId,
              accessRevision,
            );
            return { data, externalVersion } satisfies ResolvedIssue;
          }),
        ),
      ),
  });
}

// Relies on openSqlite() exposing a single serialised SQLite connection per process:
// in-process revocations bump sqliteIssueActivity.accessRevision() synchronously under that
// serialised connection, while cross-process writes advance PRAGMA data_version.
export function readAccessVersionOnBackend(organisationId: string) {
  return onBackend({
    postgres: () => Effect.succeed("0:0"),
    sqlite: ({ db, accessRevision }) => sqliteSnapshotVersion(db, organisationId, accessRevision),
  });
}

function confirmStreamAccess<A extends Access, E, R>(
  subscriber: Subscriber,
  resolve: (update?: Update) => Effect.Effect<A, E, R>,
  update?: Update,
  readExternalVersion?: () => Effect.Effect<string | number, E, R>,
) {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 3; attempt++) {
      const revision = subscriber.accessRevision;
      const access = yield* resolve(update);
      if (access.externalVersion !== undefined) {
        if (subscriber.accessRevision === revision) {
          return { access, revision, externalVersion: access.externalVersion };
        }
        continue;
      }
      const externalVersion = readExternalVersion ? yield* readExternalVersion() : undefined;
      if (subscriber.accessRevision === revision) {
        return { access, revision, externalVersion };
      }
    }
    return yield* Effect.fail(problem(503, "Live access is changing. Reconnect and reload."));
  });
}

function resolveCachedNonIssueUpdate(
  access: Access,
  update: Exclude<Update, "accessChanged" | DocumentUpdate | BadgeUpdate>,
): Access["data"] {
  if (!access.projects.has(update.projectId)) return null;
  if (access.mode === "organisation") return update.data;
  switch (update.event) {
    case "decisionChanged":
      return update.data;
    case "projectEvidenceChanged":
      return access.readableProjects.has(update.trackerProjectId) ? update.data : null;
    case "issueChanged":
      return access.isAdmin ? update.data : null;
  }
}

/**
 * Formats queued updates for one SSE subscriber. When `useCache` is enabled (SQLite), uses cached
 * access until `accessChanged` advances `subscriber.accessRevision`, an in-process revocation bumps
 * the organisation's synchronous SQLite access revision, or an external SQLite writer increments
 * `data_version`. Scoped non-admin issue updates verify placement and read the snapshot version in
 * one SQLite read snapshot so no extra database acquisition happens after checking placement. When
 * disabled (PostgreSQL), confirms access in a snapshot taken after the event was received so
 * async `LISTEN` delivery cannot race ahead of a committed revocation.
 */
export function subscriberChangesStream<E, R>(
  subscriber: Subscriber,
  initial: {
    readonly access: Access;
    readonly revision: number;
    readonly externalVersion?: string | number;
  },
  resolveAccess: (update?: Update) => Effect.Effect<EventAccess<E>, E, R>,
  resolveIssue: (
    update: IssueUpdate,
    visible: string[],
    isAdmin: boolean,
  ) => Effect.Effect<ResolvedIssue | IssueChange | null, E, R>,
  readExternalVersion?: () => Effect.Effect<string | number, E, R>,
  useCache = true,
) {
  let access = initial.access;
  let cachedRevision = initial.revision;
  let cachedExternalVersion = initial.externalVersion;
  return Stream.fromEffectRepeat(Queue.take(subscriber.queue)).pipe(
    Stream.mapEffect((update) =>
      Effect.gen(function* () {
        const handleRefresh = (refreshUpdate: Update) =>
          Effect.gen(function* () {
            const confirmed = yield* confirmStreamAccess(
              subscriber,
              resolveAccess,
              refreshUpdate,
              readExternalVersion,
            );
            cachedRevision = confirmed.revision;
            cachedExternalVersion = confirmed.externalVersion;
            if (confirmed.access.fingerprint !== access.fingerprint) {
              access = confirmed.access;
              subscriber.operated = access.operated;
              subscriber.projects = access.projects;
              // The client reloads after this event. Drop stale payloads but preserve a concurrent hint.
              const discarded = yield* Queue.clear(subscriber.queue);
              if (discarded.includes("accessChanged")) enqueue(subscriber, "accessChanged");
              return "event: accessChanged\ndata: null\n\n";
            }
            if (confirmed.access.badge && subscriber.badges)
              return yield* Effect.fromResult(confirmed.access.badge);
            if (refreshUpdate === "accessChanged" || !concerns(access.projects, refreshUpdate))
              return null;
            const { data } = confirmed.access;
            if (!data) return null;
            return `event: ${refreshUpdate.event}\ndata: ${JSON.stringify(data)}\n\n`;
          });

        if (!useCache) {
          return yield* handleRefresh(update);
        }
        // The cached access names projects, not documents.
        if (
          update === "accessChanged" ||
          update.event === "notificationsChanged" ||
          update.event === "channelStatusChanged" ||
          update.event === "documentChanged" ||
          subscriber.accessRevision !== cachedRevision
        ) {
          return yield* handleRefresh(update);
        }
        if (!access.projects.has(update.projectId)) return null;
        const needsIssueLookup =
          access.mode !== "organisation" && !access.isAdmin && update.event === "issueChanged";
        if (needsIssueLookup) {
          const raw = yield* resolveIssue(update, [...access.readableProjects], access.isAdmin);
          const resolved: ResolvedIssue =
            raw !== null && typeof raw === "object" && "data" in raw ? raw : { data: raw };
          const externalVersion =
            resolved.externalVersion !== undefined
              ? resolved.externalVersion
              : readExternalVersion
                ? yield* readExternalVersion()
                : undefined;
          if (
            subscriber.accessRevision !== cachedRevision ||
            (cachedExternalVersion !== undefined &&
              externalVersion !== undefined &&
              externalVersion !== cachedExternalVersion)
          ) {
            return yield* handleRefresh(update);
          }
          if (!resolved.data) return null;
          return `event: ${update.event}\ndata: ${JSON.stringify(resolved.data)}\n\n`;
        }
        const externalChanged = readExternalVersion
          ? (yield* readExternalVersion()) !== cachedExternalVersion
          : false;
        if (subscriber.accessRevision !== cachedRevision || externalChanged) {
          return yield* handleRefresh(update);
        }
        const data = resolveCachedNonIssueUpdate(access, update);
        if (!data) return null;
        return `event: ${update.event}\ndata: ${JSON.stringify(data)}\n\n`;
      }),
    ),
    Stream.filter((event): event is string => event !== null),
  );
}

export function subscribe(references: readonly string[], badges: boolean) {
  return Effect.gen(function* () {
    const hub = yield* UpdateHub;
    const store = yield* Notifications;
    const selected = yield* SelectedDatabase;
    const member = yield* CurrentMember;
    const queue = yield* Queue.dropping<Update, import("effect/Cause").Done>(queueCapacity);
    const subscriber: Subscriber = {
      organisationId: member.organisationId,
      memberId: member.id,
      badges,
      accessRevision: 0,
      queue,
    };
    const admission = yield* Effect.acquireRelease(
      Effect.sync(() => hub.subscribe(subscriber)),
      (result) =>
        Effect.sync(() => {
          if (result === "accepted") hub.remove(subscriber);
        }),
    );
    const readVersion =
      selected.backend === "sqlite"
        ? () => readAccessVersionOnBackend(member.organisationId)
        : undefined;
    // Reserve the stream before taking its snapshot so access invalidations cannot slip past it.
    // A bad project reference still takes precedence over admission errors.
    const initial = yield* confirmStreamAccess(
      subscriber,
      () => streamAccess(member, { references }),
      undefined,
      readVersion,
    );
    if (admission === "offline")
      return yield* Effect.fail(problem(503, "The issue update listener is reconnecting."));
    if (admission === "full")
      return yield* Effect.fail(problem(429, "Too many live update streams."));
    const requested = initial.access.projects;
    subscriber.projects = requested;
    subscriber.operated = initial.access.operated;
    if (!badges && !requested.size && initial.access.mode !== "scoped")
      return yield* Effect.fail(problem(400, "Supply at least one project."));
    // Two tokens for one member can confer different authority.
    const authority = JSON.stringify([
      member.organisationId,
      member.id,
      member.roleSource,
      member.tokenGrant,
      member.service,
    ]);
    const resolveAccess = (update?: Update) => {
      if (!update || update === "accessChanged") return streamAccess(member, requested, update);
      return hub.readEvent(update, authority, eventAccess(member, store, update)).pipe(
        Effect.map((access) =>
          access.mode === "organisation"
            ? { ...access, projects: requested, readableProjects: requested }
            : {
                ...access,
                projects: new Set([...requested].filter((id) => access.readableProjects.has(id))),
              },
        ),
      );
    };
    const lifetime = Math.max(0, Math.min(180_000, member.tokenExpiresAt * 1000 - Date.now()));
    const changes = subscriberChangesStream(
      subscriber,
      initial,
      resolveAccess,
      (update, visible, admin) =>
        visibleIssueOnBackend(member.organisationId, admin, update, visible),
      readVersion,
      selected.backend === "sqlite",
    ).pipe(
      Stream.catch(() => Stream.empty),
      Stream.provideService(SelectedDatabase, selected),
    );
    const events = Stream.succeed(
      badges ? 'event: ready\ndata: {"badges":true}\n\n' : "event: ready\ndata: null\n\n",
    ).pipe(
      Stream.concat(changes),
      Stream.interruptWhen(Effect.sleep(lifetime)),
      Stream.merge(
        Stream.fromEffectSchedule(
          Effect.succeed(": keepalive\n\n"),
          Schedule.spaced("15 seconds"),
        ).pipe(Stream.drop(1)),
        { haltStrategy: "left" },
      ),
      Stream.encodeText,
    );
    return HttpServerResponse.stream(events, {
      contentType: "text/event-stream",
      headers: { "X-Accel-Buffering": "no", "X-Content-Type-Options": "nosniff" },
    });
  });
}

export const updatesHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof updatesGroup>,
) =>
  handlers.handle("subscribe", ({ query }) =>
    handleDb(subscribe(query.project ?? [], query.badges === "true")),
  );
