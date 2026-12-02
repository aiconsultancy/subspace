import { and, eq, inArray, isNull } from "drizzle-orm";
import { PgClient } from "@effect/sql-pg";
import { Context, Effect, Layer, Option, Queue, Schedule, Schema, Stream } from "effect";
import { HttpServerResponse } from "effect/http";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { type Config } from "./config";
import { Database } from "./db";
import { CurrentMember, isAdministrator, type Member } from "./identity";
import {
  currentInitiativeActor,
  initiativeMode,
  loadInitiativePolicy,
  readableProjectIds,
} from "./initiative-policy";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, problem, TooManyRequests } from "./problems";
import { readProject } from "./projects";
import { issues, projects } from "./schema";
import { NullableString, Ref, Timestamp, Uuid } from "./validation";
import { Version } from "./initiative-contract";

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
  Schema.Struct({
    organisationId: Uuid,
    projectId: Uuid,
    ...Change.fields,
  }),
);
const ScopeNotification = Schema.fromJsonString(
  Schema.Struct({
    organisationId: Uuid,
    accessChanged: Schema.Literal(true),
  }),
);
const decodeChange = Schema.decodeUnknownOption(Notification);
const decodeScope = Schema.decodeUnknownOption(ScopeNotification);
type Update = { projectId: string; data: typeof Change.Type } | "accessChanged";
type Db = (typeof Database)["Service"];

type Subscriber = {
  organisationId: string;
  memberId: string;
  projects: ReadonlySet<string>;
  accessRevision: number;
  queue: Queue.Queue<Update, import("effect/Cause").Done>;
};

export class UpdateHub extends Context.Service<
  UpdateHub,
  {
    subscribe: (subscriber: Subscriber) => "offline" | "full" | "accepted";
    remove: (subscriber: Subscriber) => void;
  }
>()("subspace/UpdateHub") {}

function enqueue(subscriber: Subscriber, update: Update) {
  // Closing drops queued changes and lets a lagging client reload its current access.
  if (!Queue.offerUnsafe(subscriber.queue, update)) Queue.shutdownUnsafe(subscriber.queue);
}

export function updateHubLayer(limits: Config["updates"]) {
  return Layer.effect(
    UpdateHub,
    Effect.gen(function* () {
      const pg = yield* PgClient.PgClient;
      const subscribers = new Set<Subscriber>();
      let online = false;
      const listen = Effect.gen(function* () {
        const queue = yield* pg.listen("subspace_issues");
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
        yield* Stream.runForEach(Stream.fromQueue(queue), ({ payload }) =>
          Effect.sync(() => {
            const access = decodeScope(payload);
            if (Option.isSome(access)) {
              for (const subscriber of subscribers) {
                if (subscriber.organisationId === access.value.organisationId) {
                  subscriber.accessRevision++;
                  enqueue(subscriber, "accessChanged");
                }
              }
              return;
            }
            const result = decodeChange(payload);
            if (Option.isNone(result)) return;
            const { organisationId, projectId, ...data } = result.value;
            for (const subscriber of subscribers) {
              if (
                subscriber.organisationId === organisationId &&
                subscriber.projects.has(projectId)
              )
                enqueue(subscriber, { projectId, data });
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
      query: { project: Schema.optional(Schema.Array(Ref).check(Schema.isMaxLength(64))) },
      success: HttpApiSchema.StreamSse({ data: Schema.NullOr(Change), keepAlive: "15 seconds" }),
      error: [...endpointErrors, TooManyRequests],
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

function streamAccess(db: Db, member: Member, requested: ReadonlySet<string>, update?: Update) {
  return db.transaction(
    (tx) =>
      Effect.gen(function* () {
        const mode = yield* initiativeMode(tx, member);
        if (mode === "organisation")
          return {
            mode,
            fingerprint: mode,
            projects: requested,
            data: update && update !== "accessChanged" ? update.data : null,
          };
        const actor = yield* currentInitiativeActor(tx, member);
        const policy = yield* loadInitiativePolicy(tx, actor, undefined, mode);
        const rows = yield* tx
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(
              eq(projects.organisationId, member.organisationId),
              isNull(projects.archivedAt),
              isAdministrator(actor)
                ? undefined
                : inArray(projects.id, readableProjectIds(tx, actor, policy)),
            ),
          );
        const grants = [...policy.grants.entries()].sort(([left], [right]) =>
          left.localeCompare(right),
        );
        const ids = rows.map(({ id }) => id).sort();
        const allowed = new Set(ids.filter((id) => requested.has(id)));
        const data =
          update && update !== "accessChanged" && allowed.has(update.projectId)
            ? yield* visibleUpdate(tx, actor, update, ids)
            : null;
        return {
          mode,
          fingerprint: JSON.stringify([mode, actor.role, grants, ids]),
          projects: allowed,
          data,
        };
      }),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

function visibleUpdate(db: Db, actor: Member, update: Exclude<Update, string>, visible: string[]) {
  return Effect.gen(function* () {
    if (isAdministrator(actor)) return update.data;
    const { organisationId } = actor;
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

function confirmStreamAccess(
  db: Db,
  member: Member,
  subscriber: Subscriber,
  requested: ReadonlySet<string>,
  update: Update,
) {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < 3; attempt++) {
      const revision = subscriber.accessRevision;
      const access = yield* streamAccess(db, member, requested, update);
      if (subscriber.accessRevision === revision) return access;
    }
    return yield* Effect.fail(problem(503, "Live access is changing. Reconnect and reload."));
  });
}

function subscribe(references: readonly string[]) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const hub = yield* UpdateHub;
    const member = yield* CurrentMember;
    const requestedIds = yield* Effect.forEach([...new Set(references)], (reference) =>
      Effect.gen(function* () {
        const { project } = yield* readProject(db, member, reference);
        if (project.archivedAt) return yield* Effect.fail(problem(404, "Project unavailable."));
        return project.id;
      }),
    );
    const requested = new Set(requestedIds);
    const queue = yield* Queue.dropping<Update, import("effect/Cause").Done>(64);
    const subscriber = {
      organisationId: member.organisationId,
      memberId: member.id,
      projects: new Set(requested),
      accessRevision: 0,
      queue,
    };
    yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const admission = hub.subscribe(subscriber);
        if (admission === "offline")
          return yield* Effect.fail(problem(503, "The issue update listener is reconnecting."));
        if (admission === "full")
          return yield* Effect.fail(problem(429, "Too many live update streams."));
      }),
      () => Effect.sync(() => hub.remove(subscriber)),
    );
    let access = yield* streamAccess(db, member, requested);
    if (!requested.size && access.mode !== "scoped")
      return yield* Effect.fail(problem(400, "Supply at least one project."));
    if (access.projects.size !== requested.size)
      return yield* Effect.fail(problem(404, "Project unavailable."));
    const lifetime = Math.max(0, Math.min(180_000, member.tokenExpiresAt * 1000 - Date.now()));
    const changes = Stream.fromQueue(queue).pipe(
      Stream.mapEffect((update) =>
        Effect.gen(function* () {
          const current = yield* confirmStreamAccess(db, member, subscriber, requested, update);
          if (current.fingerprint !== access.fingerprint) {
            access = current;
            subscriber.projects.clear();
            for (const project of access.projects) subscriber.projects.add(project);
            // The client reloads after this event. Drop stale payloads but preserve a concurrent hint.
            const discarded = yield* Queue.clear(queue);
            if (discarded.includes("accessChanged")) enqueue(subscriber, "accessChanged");
            return "event: accessChanged\ndata: null\n\n";
          }
          if (update === "accessChanged" || !access.projects.has(update.projectId)) return null;
          const { data } = current;
          return data ? `event: issueChanged\ndata: ${JSON.stringify(data)}\n\n` : null;
        }),
      ),
      Stream.filter((event): event is string => event !== null),
      Stream.catch(() => Stream.empty),
    );
    const events = Stream.succeed("event: ready\ndata: null\n\n").pipe(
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
) => handlers.handle("subscribe", ({ query }) => handleDb(subscribe(query.project ?? [])));
