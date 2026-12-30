import { Cause, Effect, Schema } from "effect";
import { HttpApiEndpoint } from "effect/http-api";
import { onBackend } from "./db/selected";
import { sqliteReadSnapshot } from "./db/sqlite";
import type { Member } from "./identity";
import { endpointErrors } from "./problems";
import { OfficerBriefing, ThreadRootId } from "./stores/channel-maintenance";
import { Timestamp, Uuid } from "./validation";
import { readChannel, readFleet, reconcile } from "./stores/channel-status";

const path = "/fleets/:fleetId/channel-status";
const params = { fleetId: Uuid };
const revision = Schema.Int.check(Schema.isGreaterThan(0));
const briefing = Schema.Struct({
  revision,
  author: Schema.String,
  updatedAt: Timestamp,
  headline: Schema.String,
  body: Schema.String,
  nextStep: Schema.String,
  phase: Schema.String,
  generated: Schema.Boolean,
  detailsHref: Schema.optional(Schema.String),
  shipDetailsHref: Schema.optional(Schema.String),
}).annotate({ identifier: "ChannelBriefing" });
const action = Schema.Struct({
  id: Schema.String,
  shipId: Schema.NullOr(Uuid),
  assigneeId: Schema.optional(Uuid),
  reviewerLogin: Schema.optional(Schema.String),
  kind: Schema.String,
  reference: Schema.String,
  threadRootId: Schema.optionalKey(ThreadRootId),
  title: Schema.String,
  urgent: Schema.Boolean,
  createdAt: Timestamp,
}).annotate({ identifier: "ChannelAction" });
const fields = {
  shipId: Schema.NullOr(Uuid),
  enabled: Schema.Boolean,
  confirmed: Schema.Boolean,
  checkedAt: Schema.optional(Timestamp),
  audienceVersion: Schema.optional(Schema.String),
  workVersion: Schema.optional(Schema.String),
  baseRevision: Schema.NullOr(revision),
  issueReferences: Schema.Array(Schema.String),
  freshness: Schema.Literals(["current", "pending", "stale", "unverified", "empty"]),
  current: Schema.NullOr(briefing),
  actions: Schema.Array(action),
};
const query = Schema.Struct({ shipId: Schema.optional(Uuid), before: Schema.optional(revision) });
const payload = Schema.Struct({
  refresh: Schema.optional(Schema.Boolean),
  beginTurn: Schema.optional(Schema.Boolean),
  operationId: Schema.optional(Uuid),
  expectedOfficerId: Schema.optional(Uuid),
  expectedFleetId: Schema.optional(Uuid),
  expectedShipId: Schema.optional(Schema.NullOr(Uuid)),
  baseRevision: Schema.optional(Schema.NullOr(revision)),
  audienceVersion: Schema.optional(Schema.String),
  workVersion: Schema.optional(Schema.String),
  briefing: Schema.optional(OfficerBriefing),
  intervalMinutes: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1440 })),
  ),
}).annotate({ parseOptions: { onExcessProperty: "error" } });

export type Reconciliation = typeof payload.Type;
export const channelStatusEndpoints = [
  HttpApiEndpoint.get("channelStatuses", `${path}es`, {
    params,
    success: Schema.Struct({ items: Schema.Array(Schema.Struct(fields)) }),
    error: endpointErrors,
  }),
  HttpApiEndpoint.get("channelStatus", path, {
    params,
    query,
    success: Schema.Struct({
      ...fields,
      history: Schema.Array(briefing),
      nextBefore: Schema.NullOr(revision),
    }),
    error: endpointErrors,
  }),
  HttpApiEndpoint.post("reconcileChannelStatus", `${path}/reconcile`, {
    params,
    payload,
    success: Schema.Struct({
      changed: Schema.Boolean,
      baseRevision: Schema.optional(revision),
      workVersion: Schema.optional(Schema.String),
      audienceVersion: Schema.optional(Schema.String),
      revision: Schema.NullOr(revision),
      nextDueAt: Schema.NullOr(Timestamp),
    }),
    error: endpointErrors,
  }),
] as const;

export function channelStatuses(member: Member, fleet: string) {
  const id = fleet.toLowerCase();
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) => readFleet({ backend: "postgres", db: tx }, member, id), {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      }),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) => readFleet({ backend: "sqlite", db: tx }, member, id)),
      ),
  });
}

export function channelStatus(member: Member, fleet: string, filters: typeof query.Type) {
  const id = fleet.toLowerCase();
  const ship = filters.shipId?.toLowerCase() ?? null;
  return onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) => readChannel({ backend: "postgres", db: tx }, member, id, ship, filters.before),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          readChannel({ backend: "sqlite", db: tx }, member, id, ship, filters.before),
        ),
      ),
  });
}

// A simultaneous check can lose the serialisation race, or claim the same first
// revision. Repeat only those conflicts, taking a new snapshot each time.
function conflicts(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (Cause.isCause(error))
    return error.reasons.some((reason) => Cause.isFailReason(reason) && conflicts(reason.error));
  if ("code" in error && error.code === "40001") return true;
  if ("constraint" in error && error.constraint === "channel_statuses_pkey") return true;
  return "cause" in error && conflicts(error.cause);
}

export function reconcileChannelStatus(member: Member, fleet: string, input: typeof payload.Type) {
  const id = fleet.toLowerCase();
  return onBackend({
    postgres: (db) =>
      db
        .transaction((tx) => reconcile({ backend: "postgres", db: tx }, member, id, input), {
          isolationLevel: "repeatable read",
        })
        .pipe(Effect.retry({ times: 2, while: conflicts })),
    sqlite: ({ db }) =>
      db.transaction((tx) => reconcile({ backend: "sqlite", db: tx }, member, id, input)),
  });
}
