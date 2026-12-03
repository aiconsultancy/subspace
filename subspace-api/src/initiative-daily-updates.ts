import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiSchema } from "effect/http-api";
import { onBackend } from "./db/selected";
import { sqliteReadSnapshot } from "./db/sqlite";
import type { Member } from "./identity";
import { endpointErrors } from "./problems";
import { activityWith, listWith, publishWith } from "./stores/initiative-daily-updates/policy";
import { dailyUpdatesPostgres } from "./stores/initiative-daily-updates/postgres";
import { dailyUpdatesSqlite } from "./stores/initiative-daily-updates/sqlite";
import { DateOnly, Timestamp, Uuid } from "./validation";

const DailyUpdate = Schema.Struct({
  initiativeId: Uuid,
  reportDate: DateOnly,
  authorId: Uuid,
  body: Schema.String,
  publishedAt: Timestamp,
});
const Evidence = Schema.Struct({
  kind: Schema.Literals(["issue", "decision", "pullRequest"]),
  reference: Schema.String,
  title: Schema.String,
  state: Schema.String,
  occurredAt: Timestamp,
});
const listQuery = Schema.Struct({
  from: Schema.optional(DateOnly),
  through: Schema.optional(DateOnly),
  before: Schema.optional(DateOnly),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
});
const offsetInstant = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|[+-]\d{2}:\d{2})$/u),
);
const reportWindow = { from: offsetInstant, through: offsetInstant };
const activityQuery = Schema.Struct({
  from: offsetInstant,
  through: offsetInstant,
  after: Schema.optional(Uuid),
});
const path = "/initiatives/:id/daily-updates";
export const listInitiativeDailyUpdatesEndpoint = HttpApiEndpoint.get(
  "listInitiativeDailyUpdates",
  path,
  {
    params: { id: Uuid },
    query: listQuery,
    success: Schema.Struct({
      items: Schema.Array(DailyUpdate),
      nextBefore: Schema.NullOr(DateOnly),
    }),
    error: endpointErrors,
  },
);
export const publishInitiativeDailyUpdateEndpoint = HttpApiEndpoint.put(
  "publishInitiativeDailyUpdate",
  `${path}/:reportDate`,
  {
    params: { id: Uuid, reportDate: DateOnly },
    payload: Schema.Struct({ ...reportWindow, timeZone: Schema.String }),
    success: [DailyUpdate, HttpApiSchema.NoContent],
    error: endpointErrors,
  },
);
export const initiativeDailyUpdateActivityEndpoint = HttpApiEndpoint.get(
  "initiativeDailyUpdateActivity",
  "/fleets/:fleetId/initiative-daily-update-activity",
  {
    params: { fleetId: Uuid },
    query: activityQuery,
    success: Schema.Struct({
      items: Schema.Array(
        Schema.Struct({
          initiativeId: Uuid,
          name: Schema.String,
          evidence: Schema.Array(Evidence),
        }),
      ),
      nextAfter: Schema.NullOr(Uuid),
    }),
    error: endpointErrors,
  },
);

export function listInitiativeDailyUpdates(
  member: Member,
  id: string,
  query: typeof listQuery.Type,
) {
  const initiativeId = id.toLowerCase();
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) => listWith(dailyUpdatesPostgres(tx), member, initiativeId, query), {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      }),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) => listWith(dailyUpdatesSqlite(tx), member, initiativeId, query)),
      ),
  });
}
export function publishInitiativeDailyUpdate(
  member: Member,
  id: string,
  reportDate: string,
  window: { from: string; through: string; timeZone: string },
) {
  const initiativeId = id.toLowerCase();
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        publishWith(dailyUpdatesPostgres(tx), member, initiativeId, reportDate, window),
      ),
    // The writable SQLite connection begins with BEGIN IMMEDIATE, before any policy reads.
    sqlite: ({ db }) =>
      db.transaction((tx) =>
        publishWith(dailyUpdatesSqlite(tx), member, initiativeId, reportDate, window),
      ),
  });
}
export function initiativeDailyUpdateActivity(
  member: Member,
  fleet: string,
  query: typeof activityQuery.Type,
) {
  const fleetId = fleet.toLowerCase();
  const cursor = { ...query, after: query.after?.toLowerCase() };
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) => activityWith(dailyUpdatesPostgres(tx), member, fleetId, cursor), {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      }),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) => activityWith(dailyUpdatesSqlite(tx), member, fleetId, cursor)),
      ),
  });
}
