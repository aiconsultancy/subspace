import { DecisionChangeEvent } from "./decision-activity";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Context, Effect, Layer, Option, Queue, Schedule, Schema, Stream } from "effect";
import { HttpEffect, HttpServerResponse } from "effect/http";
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
  canEditProjectWork,
  projectGrant,
  type ProjectScopeTarget,
} from "./stores/initiative-access/policy";
import {
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "./stores/initiative-access/sqlite";
import { NullableString, Ref, Timestamp, Uuid } from "./validation";
import { Version } from "./initiative-contract";
import { DocumentChangeEvent, DocumentChangeNotice } from "./updates/document-change";
import { ProjectEvidenceChange, ProjectEvidenceNotice } from "./updates/project-evidence";
import {
  formatPosition,
  noRun,
  parsePosition,
  type Position,
  recentNotices,
} from "./updates/positions";
import { shareWaitingReads } from "./updates/waiting-reads";
import { activeProjectIds } from "./stores/project-lookup/references";

import { type NotificationReads, Notifications } from "./stores/notifications/contract";
import {
  BadgeData,
  badgeEvent,
  type BadgeUpdate,
  InboxNotice,
  FleetNotice,
  type LiveMessage,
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
type DecodedNotice = { readonly organisationId: string; readonly update: Update };
/** A notice with its number in the listening session. */
export type Notice = DecodedNotice & { readonly seq: number };

function decodeUpdate(payload: string): DecodedNotice | undefined {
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
  projects: ReadonlySet<string>;
  accessRevision: number;
  badges?: boolean;
  operated?: Set<string>;
  queue: Queue.Queue<Notice, import("effect/Cause").Done>;
};

/** Where a stream begins. `resumed`: its queue holds all that its client missed before that. */
type Admission = Pick<Position, "run" | "seq"> & { readonly resumed: boolean };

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
    /** Adds a stream and queues what its client missed since `from`. No notice falls between the two. */
    subscribe: (subscriber: Subscriber, from?: Position) => "offline" | "full" | Admission;
    /** Where a client that reads from now on can start its stream. Null while there is no listener. */
    position: () => string | null;
    remove: (subscriber: Subscriber) => void;
    readEvent: (
      event: StreamEvent,
      authority: string,
      read: ReturnType<typeof eventAccess>,
    ) => ReturnType<typeof eventAccess>;
  }
>()("subspace/UpdateHub") {}

function enqueue(subscriber: Subscriber, notice: Notice) {
  // Closing drops queued changes. The client reconnects from the last one that it received.
  if (!Queue.offerUnsafe(subscriber.queue, notice)) Queue.shutdownUnsafe(subscriber.queue);
}

function deliver(subscriber: Subscriber, notice: Notice) {
  if (notice.update === "accessChanged") subscriber.accessRevision++;
  enqueue(subscriber, notice);
}

function accepts(subscriber: Subscriber, { organisationId, update }: Notice) {
  if (subscriber.organisationId !== organisationId) return false;
  if (update === "accessChanged") return true;
  if (update.event === "notificationsChanged")
    return subscriber.badges && subscriber.memberId === update.inboxUserId;
  if (update.event === "channelStatusChanged")
    return subscriber.badges && (!subscriber.operated || subscriber.operated.has(update.fleetId));
  return concerns(subscriber.projects, update);
}

/** Half of a stream's queue, which leaves the rest for what happens meanwhile. */
const missedLimit = 64;

/** Access and counts are read when they are sent, so the last notice of each is enough. */
function subjectOf(notice: Notice) {
  const { update } = notice;
  if (update === "accessChanged") return update;
  if (update.event === "channelStatusChanged") return update.fleetId;
  return update.event === "notificationsChanged" ? update.event : notice;
}

/** The notices that concern a stream, or undefined when reading the page again costs less. */
function missedBy(subscriber: Subscriber, notices: readonly Notice[]) {
  const missed = new Map<unknown, Notice>();
  for (const notice of notices) {
    if (!accepts(subscriber, notice)) continue;
    missed.delete(subjectOf(notice));
    missed.set(subjectOf(notice), notice);
  }
  return missed.size > missedLimit ? undefined : [...missed.values()];
}

export function updateHubLayer(limits: Config["updates"]) {
  return Layer.effect(
    UpdateHub,
    Effect.gen(function* () {
      const source = yield* IssueChangeSource;
      const subscribers = new Set<Subscriber>();
      const begin = () => recentNotices<DecodedNotice>();
      /** Undefined while there is no listener. */
      let recent: ReturnType<typeof begin> | undefined;
      const listen = Effect.gen(function* () {
        const changes = yield* source.open();
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            recent = begin();
          }),
          () =>
            Effect.sync(() => {
              recent = undefined;
              for (const subscriber of subscribers) Queue.shutdownUnsafe(subscriber.queue);
            }),
        );
        yield* Stream.runForEach(changes, (payload) =>
          Effect.sync(() => {
            const decoded = decodeUpdate(payload);
            if (!decoded || !recent) {
              // A newer process can send what this one does not know. Nobody can resume past it.
              recent = begin();
              return;
            }
            const notice = recent.add(decoded);
            for (const subscriber of subscribers)
              if (accepts(subscriber, notice)) deliver(subscriber, notice);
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
        position: () =>
          recent ? formatPosition({ run: recent.run, seq: recent.last(), access: "" }) : null,
        subscribe(subscriber, from) {
          if (!recent) return "offline";
          if (subscribers.size >= limits.total) return "full";
          let active = 0;
          for (const current of subscribers) {
            if (current.memberId === subscriber.memberId && ++active >= limits.perUser)
              return "full";
          }
          subscribers.add(subscriber);
          const seq = recent.last();
          const notices = from && recent.after(from);
          const missed = notices && missedBy(subscriber, notices);
          const last = missed?.pop();
          for (const notice of missed ?? []) deliver(subscriber, notice);
          // The last one also takes the client past the notices that do not concern it.
          if (last) deliver(subscriber, { ...last, seq });
          return {
            run: recent.run,
            seq: from && last ? from.seq : seq,
            resumed: missed !== undefined,
          };
        },
        remove(subscriber) {
          subscribers.delete(subscriber);
          Queue.shutdownUnsafe(subscriber.queue);
        },
      };
    }),
  );
}

export const StreamData = Schema.NullOr(
  Schema.Union([
    Change,
    DecisionChangeEvent,
    ProjectEvidenceChange,
    DocumentChangeEvent,
    BadgeData,
  ]),
);

export const updatesGroup = HttpApiGroup.make("updates")
  .add(
    HttpApiEndpoint.get("subscribe", "/updates", {
      headers: { "last-event-id": Schema.optional(Schema.String) },
      query: {
        badges: Schema.optional(Schema.Literal("true")),
        project: Schema.optional(Schema.Array(Ref).check(Schema.isMaxLength(64))),
      },
      success: HttpApiSchema.StreamSse({
        data: StreamData,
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
  readonly projects: ReadonlySet<string>;
  readonly readableProjects: ReadonlySet<string>;
  readonly data: IssueChange | DecisionChange | EvidenceChange | DocumentChange | null;
  readonly externalVersion?: string | number;
};

/** What a member may read, whatever a stream asks for. In organisation mode that is every project. */
type MemberAccess = Omit<Access, "projects"> & { readonly actor: Member };

/** The access of one stream: the projects it asked for that the member can still read, and their event. */
function requestedAccess<A extends MemberAccess>(
  access: A,
  requested: ReadonlySet<string>,
  update?: Update,
) {
  const projects =
    access.mode === "organisation"
      ? requested
      : new Set([...requested].filter((id) => access.readableProjects.has(id)));
  const wanted = update && update !== "accessChanged" && concerns(projects, update);
  return { ...access, projects, data: wanted ? access.data : null };
}

const operatedIds = (fleets: MyFleets) =>
  new Set(fleets.items.filter((item) => item.role !== "observer").map((item) => item.id));

type MyFleets = Effect.Success<ReturnType<typeof readMyFleets>>;

/** By ID and without names: a fleet that gets another name leaves everybody's access as it was. */
const fleetRights = ({ items }: MyFleets) =>
  items.map(({ id, role, canMessage }) => `${id} ${role} ${canMessage}`).sort();

/**
 * Short, as every event carries it in its position. Clients hold it across an upgrade: when what goes
 * in here changes, each of them hears once that its access changed.
 */
const fingerprintOf = (...access: readonly unknown[]) =>
  Bun.hash(JSON.stringify(access)).toString(36);

function organisationAccess(actor: Member, fleets: MyFleets, update?: Update): MemberAccess {
  return {
    mode: "organisation",
    isAdmin: true,
    actor,
    operated: operatedIds(fleets),
    fingerprint: fingerprintOf("organisation", actor.role, fleetRights(fleets)),
    readableProjects: new Set(),
    data: update && update !== "accessChanged" ? update.data : null,
  };
}

function scopedAccess<E, R>(
  actor: Member,
  policy: InitiativePolicy,
  readable: readonly ProjectScopeTarget[],
  fleets: MyFleets,
  update: Update | undefined,
  visibleUpdate: (
    update: IssueUpdate,
    visible: string[],
  ) => Effect.Effect<IssueChange | null, E, R>,
  documentVisible: (documentId: string) => Effect.Effect<boolean, E, R>,
): Effect.Effect<MemberAccess, E, R> {
  return Effect.gen(function* () {
    const ids = readable.map(({ id }) => id);
    const readableProjects = new Set(ids);
    const admin = isAdministrator(actor);
    // An administrator sees every project and initiative: another one is a change of the directory.
    const grants = [...policy.grants.entries()]
      .filter(([, { source }]) => source !== "organisationAdmin")
      .sort(([left], [right]) => left.localeCompare(right));
    const direct = [...policy.projectGrants.entries()].sort(([left], [right]) =>
      left.localeCompare(right),
    );
    // Whether they may edit it too, which its move between two of their initiatives can change alone.
    const abilities =
      admin ||
      readable
        .map(
          (project) =>
            `${project.id} ${canEditProjectWork({ archivedAt: null }, policy, projectGrant(policy, project))}`,
        )
        .sort();
    let data: Access["data"] = null;
    if (update && update !== "accessChanged" && concerns(readableProjects, update)) {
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
    const access: MemberAccess = {
      mode: "scoped",
      isAdmin: admin,
      actor,
      operated: operatedIds(fleets),
      fingerprint: fingerprintOf(
        "scoped",
        actor.role,
        grants,
        direct,
        abilities,
        fleetRights(fleets),
      ),
      readableProjects,
      data,
    };
    return access;
  });
}

function postgresMemberAccess(db: Db, member: Member, update?: Update) {
  return db.transaction(
    (tx) =>
      Effect.gen(function* () {
        const mode = yield* initiativeMode(tx, member);
        const actor = yield* currentInitiativeActor(tx, member);
        const fleets = yield* readMyFleets(postgresRows(tx), actor);
        if (mode === "organisation") return organisationAccess(actor, fleets, update);
        const policy = yield* loadInitiativePolicy(tx, actor, undefined, mode);
        const rows = yield* tx
          .select({ id: projects.id, initiativeId: projects.initiativeId })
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
          rows,
          fleets,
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

function sqliteMemberAccess(
  db: SqliteDatabase,
  accessRevision: (organisationId: string) => number,
  member: Member,
  update?: Update,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      Effect.gen(function* () {
        const reads = sqliteInitiativeAuthorisation(tx);
        const mode = yield* reads.mode(member);
        const actor = yield* reads.currentActor(member);
        const fleets = yield* readMyFleets(sqliteRows(tx), actor);
        if (mode === "organisation") {
          const externalVersion = yield* sqliteSnapshotVersion(
            tx,
            member.organisationId,
            accessRevision,
          );
          return { ...organisationAccess(actor, fleets, update), externalVersion };
        }
        const policy = yield* reads.load(actor, undefined, mode);
        const rows = yield* tx
          .select({ id: sqlite.projects.id, initiativeId: sqlite.projects.initiativeId })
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
          rows,
          fleets,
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

const memberAccess = (member: Member, update?: Update) =>
  onBackend({
    postgres: (db) => postgresMemberAccess(db, member, update),
    sqlite: ({ db, accessRevision }) => sqliteMemberAccess(db, accessRevision, member, update),
  });

/** The live access of a stream's requested projects, read from the selected database's snapshot. */
export const streamAccess = (member: Member, requested: ReadonlySet<string>, update?: Update) =>
  Effect.map(memberAccess(member, update), (access) => requestedAccess(access, requested, update));

type EventAccess<E, R> = Access & { readonly badge?: Effect.Effect<LiveMessage | null, E, R> };

/** What one member may see of an event, for all of their streams. */
function eventAccess(member: Member, store: NotificationReads, update: StreamEvent) {
  return Effect.gen(function* () {
    const access = yield* memberAccess(member, update);
    if (
      (update.event === "notificationsChanged" && update.inboxUserId === member.id) ||
      (update.event === "channelStatusChanged" && access.operated?.has(update.fleetId))
    ) {
      // Read once, by the first stream that needs it: a stream that lost access sends its notice without it.
      const badge = yield* Effect.cached(badgeEvent(access.actor, store, update));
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
  access: Omit<Access, "data">,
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

const accessChanged: LiveMessage = { event: "accessChanged", data: null };

/** A server-sent event. Without a message it only moves the client's position. */
function frame(position: Position, message: LiveMessage | null) {
  const text = message ? `event: ${message.event}\ndata: ${JSON.stringify(message.data)}\n` : "";
  return `${text}id: ${formatPosition(position)}\n\n`;
}

/**
 * Formats queued updates for one SSE subscriber. Each notice gives one frame, also when the member
 * may not see it, so that the client's position keeps up. When `useCache` is enabled (SQLite), uses cached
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
    readonly run: string;
    readonly access: Access;
    readonly revision: number;
    readonly externalVersion?: string | number;
  },
  resolveAccess: (update?: Update) => Effect.Effect<EventAccess<E, R>, E, R>,
  resolveIssue: (
    update: IssueUpdate,
    visible: string[],
    isAdmin: boolean,
  ) => Effect.Effect<ResolvedIssue | IssueChange | null, E, R>,
  readExternalVersion?: () => Effect.Effect<string | number, E, R>,
  useCache = true,
) {
  let access: Omit<Access, "data"> = initial.access;
  let cachedRevision = initial.revision;
  let cachedExternalVersion = initial.externalVersion;
  return Stream.fromEffectRepeat(Queue.take(subscriber.queue)).pipe(
    Stream.mapEffect(({ update, seq }) =>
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
            const { badge, data, ...current } = confirmed.access;
            const changed = current.fingerprint !== access.fingerprint;
            access = current;
            subscriber.operated = access.operated;
            subscriber.projects = access.projects;
            if (changed) {
              // The client reloads after this event. Drop stale payloads but preserve a concurrent hint.
              const discarded = yield* Queue.clear(subscriber.queue);
              const hint = discarded.findLast((notice) => notice.update === "accessChanged");
              if (hint) enqueue(subscriber, hint);
              return accessChanged;
            }
            if (badge && subscriber.badges) return yield* badge;
            // Their own access is as it was, but not the lists of someone who sees everything.
            if (refreshUpdate === "accessChanged")
              return access.isAdmin ? { event: "directoryChanged", data: null } : null;
            if (!data) return null;
            return { event: refreshUpdate.event, data };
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
          return { event: update.event, data: resolved.data };
        }
        const externalChanged = readExternalVersion
          ? (yield* readExternalVersion()) !== cachedExternalVersion
          : false;
        if (subscriber.accessRevision !== cachedRevision || externalChanged) {
          return yield* handleRefresh(update);
        }
        const data = resolveCachedNonIssueUpdate(access, update);
        if (!data) return null;
        return { event: update.event, data };
      }).pipe(
        Effect.map((message: LiveMessage | null) =>
          frame({ run: initial.run, seq, access: access.fingerprint }, message),
        ),
      ),
    ),
    // An event that cannot be read would fail here again from the client's last position. No stream
    // goes on from this one, so the client reads everything.
    Stream.catch(() =>
      Stream.sync(() => frame({ run: noRun, seq: 0, access: access.fingerprint }, null)),
    ),
  );
}

export function subscribe(references: readonly string[], badges: boolean, lastEventId?: string) {
  return Effect.gen(function* () {
    const hub = yield* UpdateHub;
    const store = yield* Notifications;
    const selected = yield* SelectedDatabase;
    const member = yield* CurrentMember;
    // The hub needs the projects first, or an opening stream would queue the whole organisation's changes.
    const requested: ReadonlySet<string> = yield* activeProjectIds(member, references);
    // Where to go on from, and maybe a newer position, which says what access the client last heard of.
    const [from, newest = from] = (lastEventId ?? "").split(",").map(parsePosition);
    const queue = yield* Queue.dropping<Notice, import("effect/Cause").Done>(128);
    const subscriber: Subscriber = {
      organisationId: member.organisationId,
      memberId: member.id,
      projects: requested,
      badges,
      accessRevision: 0,
      queue,
    };
    const { run, seq, resumed } = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const admission = hub.subscribe(subscriber, from);
        if (admission === "offline")
          return yield* Effect.fail(problem(503, "The issue update listener is reconnecting."));
        if (admission === "full")
          return yield* Effect.fail(problem(429, "Too many live update streams."));
        return admission;
      }),
      () => Effect.sync(() => hub.remove(subscriber)),
    );
    const readVersion =
      selected.backend === "sqlite"
        ? () => readAccessVersionOnBackend(member.organisationId)
        : undefined;
    const initial = yield* confirmStreamAccess(
      subscriber,
      () => streamAccess(member, requested),
      undefined,
      readVersion,
    );
    subscriber.operated = initial.access.operated;
    if (!badges && !requested.size && initial.access.mode !== "scoped")
      return yield* Effect.fail(problem(400, "Supply at least one project."));
    if (initial.access.projects.size !== requested.size)
      return yield* Effect.fail(problem(404, "Project unavailable."));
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
      return hub
        .readEvent(update, authority, eventAccess(member, store, update))
        .pipe(Effect.map((access) => requestedAccess(access, requested, update)));
    };
    const lifetime = Math.max(0, Math.min(180_000, member.tokenExpiresAt * 1000 - Date.now()));
    const changes = subscriberChangesStream(
      subscriber,
      { ...initial, run },
      resolveAccess,
      (update, visible, admin) =>
        visibleIssueOnBackend(member.organisationId, admin, update, visible),
      readVersion,
      selected.backend === "sqlite",
    ).pipe(Stream.provideService(SelectedDatabase, selected));
    const { fingerprint } = initial.access;
    // Some changes of access send no notice, so compare it with what the client last heard. When that
    // is nothing, a missed notice leaves a doubt.
    const heard = newest?.access || fingerprint;
    const sure = resumed && (Boolean(newest?.access) || subscriber.accessRevision === 0);
    const ready = { ...(badges && { badges }), ...(sure && { resumed }) };
    const opening = [
      frame({ run, seq, access: heard }, { event: "ready", data: badges || sure ? ready : null }),
      ...(heard === fingerprint ? [] : [frame({ run, seq, access: fingerprint }, accessChanged)]),
    ];
    const events = Stream.fromIterable(opening).pipe(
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

/**
 * Puts the stream's position in the reply's `Updates-Position` header. Ask before the first read: a
 * client that reads more after this reply and then opens its stream here misses nothing in between.
 */
export const replyWithPosition = Effect.gen(function* () {
  const position = (yield* UpdateHub).position();
  if (position)
    yield* HttpEffect.appendPreResponseHandler((_request, response) =>
      Effect.succeed(HttpServerResponse.setHeader(response, "Updates-Position", position)),
    );
});

export const updatesHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof updatesGroup>,
) =>
  handlers.handle("subscribe", ({ query, headers }) =>
    handleDb(subscribe(query.project ?? [], query.badges === "true", headers["last-event-id"])),
  );
