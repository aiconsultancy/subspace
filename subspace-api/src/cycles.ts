import { NoRelay, OptionalRelay, optionalRequestBody, relayPayload, withCrew } from "./crew";
import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { onBackend } from "./db/selected";
import { CurrentMember, type Member } from "./identity";
import { Version } from "./initiative-contract";
import { IssueFields } from "./issue-contract";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import { Cycle, CycleSettings, Project, StateType } from "./projects";
import { cyclesPostgres } from "./stores/cycles/postgres";
import {
  addCycleIssuesWith,
  cycleDetailWith,
  listCycleResultsWith,
  listCycleTrackersWith,
  reconcileCyclesWith,
} from "./stores/cycles/policy";
import {
  addCycleIssuesSqlite,
  cycleDetailSqlite,
  listCycleResultsSqlite,
  listCycleTrackersSqlite,
  reconcileCyclesSqlite,
} from "./stores/cycles/sqlite";
import { PageQuery, pageOf, Ref, Timestamp, Uuid } from "./validation";

export const SetCycleSettings = Schema.Struct({
  version: Version,
  relayedCrew: NoRelay,
  ...CycleSettings.fields,
});
export const AddCycleIssues = Schema.Struct({
  relayedCrew: OptionalRelay,
  issues: Schema.Array(Ref).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
});
const ChangesSchema = Schema.Struct({
  cyclesCreated: Schema.Int,
  cyclesRemoved: Schema.Int,
  cyclesRedated: Schema.Int,
  issuesReleased: Schema.Int,
});
const ScheduleResult = Schema.Struct({ project: Project, changes: ChangesSchema });
const Outcome = Schema.Literals(["completed", "canceled", "carriedOver", "notCompleted"]);
const CycleDetail = Schema.Struct({
  ...Cycle.fields,
  projectKey: Ref,
  startsOn: Cycle.fields.startDate,
  endsOn: Cycle.fields.endDate,
  finishedAt: Schema.NullOr(Timestamp),
  finishedEarly: Schema.Boolean,
  carriedToNumber: Schema.NullOr(Schema.Int),
  progress: Schema.Struct({
    counted: Schema.Int,
    completed: Schema.Int,
    started: Schema.Int,
    toDo: Schema.Int,
    canceled: Schema.Int,
    carriedOver: Schema.Int,
    notCompleted: Schema.Int,
    points: Schema.NullOr(Schema.Struct({ total: Schema.Number, completed: Schema.Number })),
  }),
});
const Added = Schema.Struct({
  cycle: CycleDetail,
  added: Schema.Int,
  skippedCount: Schema.Int,
  skipped: Schema.Array(
    Schema.Struct({
      id: Uuid,
      identifier: Ref,
      reason: Schema.Literals(["archived", "otherProject", "closed", "otherCycle"]),
      fromTrackerId: Schema.NullOr(Uuid),
    }),
  ),
});
const Result = Schema.Struct({
  ...IssueFields.fields,
  stateType: StateType,
  stateName: Schema.String,
  points: Schema.NullOr(Schema.Number),
  outcome: Outcome,
  joinedAfterStart: Schema.Boolean,
});
const Tracker = Schema.Struct({
  ...IssueFields.fields,
  inCycle: Schema.Int,
  completedInCycle: Schema.Int,
});

export function reconcileCycles(
  member: Member,
  reference: string,
  input?: typeof SetCycleSettings.Type,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) => reconcileCyclesWith(cyclesPostgres(tx, member), reference, input)),
    sqlite: (activity) => reconcileCyclesSqlite(activity, member, reference, input),
  });
}

export function advanceCycles(
  member: Member,
  reference: string,
  relayedCrew?: Member["relayedCrew"],
) {
  return Effect.flatMap(withCrew(member, relayedCrew), (actor) =>
    reconcileCycles(actor, reference),
  );
}

export function cycleDetail(member: Member, id: string) {
  return onBackend({
    postgres: (db) => cycleDetailWith(cyclesPostgres(db, member), id),
    sqlite: ({ db }) => cycleDetailSqlite(db, member, id),
  });
}

export function addCycleIssues(
  caller: Member,
  id: string,
  references: readonly string[],
  relayedCrew?: Member["relayedCrew"],
) {
  return Effect.flatMap(withCrew(caller, relayedCrew), (member) =>
    onBackend({
      postgres: (db) =>
        db.transaction((tx) => addCycleIssuesWith(cyclesPostgres(tx, member), id, references)),
      sqlite: (activity) => addCycleIssuesSqlite(activity, member, id, references),
    }),
  );
}

const readOnly = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

export function listCycleResults(
  member: Member,
  id: string,
  query: { limit?: number; cursor?: string },
) {
  return onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) => listCycleResultsWith(cyclesPostgres(tx, member), member, id, query),
        readOnly,
      ),
    sqlite: ({ db }) => listCycleResultsSqlite(db, member, id, query),
  });
}

export function listCycleTrackers(
  member: Member,
  id: string,
  query: { limit?: number; cursor?: string },
) {
  return onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) => listCycleTrackersWith(cyclesPostgres(tx, member), member, id, query),
        readOnly,
      ),
    sqlite: ({ db }) => listCycleTrackersSqlite(db, member, id, query),
  });
}

const p = { reference: Ref };
const c = { id: Uuid };
export const cycleGroup = HttpApiGroup.make("cycles")
  .add(
    HttpApiEndpoint.put("settings", "/projects/:reference/cycle-settings", {
      params: p,
      payload: SetCycleSettings,
      success: ScheduleResult,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("reconcile", "/projects/:reference/cycles/reconcile", {
      params: p,
      payload: relayPayload,
      success: ScheduleResult,
      error: endpointErrors,
    }).annotate(OpenApi.Transform, optionalRequestBody),
    HttpApiEndpoint.get("cycle", "/issue-cycles/:id", {
      params: c,
      success: CycleDetail,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("add", "/issue-cycles/:id/issues", {
      params: c,
      payload: AddCycleIssues,
      success: Added,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("results", "/issue-cycles/:id/results", {
      params: c,
      query: PageQuery,
      success: pageOf(Result),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("trackers", "/issue-cycles/:id/trackers", {
      params: c,
      query: PageQuery,
      success: pageOf(Tracker),
      error: endpointErrors,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const cycleHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof cycleGroup>,
) =>
  handlers
    .handle("settings", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          reconcileCycles(member, params.reference, payload),
        ),
      ),
    )
    .handle("reconcile", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          advanceCycles(member, params.reference, payload?.relayedCrew),
        ),
      ),
    )
    .handle("cycle", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => cycleDetail(member, params.id))),
    )
    .handle("add", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          addCycleIssues(member, params.id, payload.issues, payload.relayedCrew),
        ),
      ),
    )
    .handle("results", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => listCycleResults(member, params.id, query)),
      ),
    )
    .handle("trackers", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => listCycleTrackers(member, params.id, query)),
      ),
    );
