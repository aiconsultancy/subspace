import { Cause, Effect, Schema } from "effect";
import { HttpApiEndpoint } from "effect/http-api";
import { onBackend } from "./db/selected";
import { sqliteReadSnapshot } from "./db/sqlite";
import type { Member } from "./identity";
import { endpointErrors } from "./problems";
import { channelRequestSources, type SourceTx } from "./channel-status-sources";
import { readMyFleets } from "./stores/fleet-access";
import { postgresRows, sqliteRows } from "./stores/fleet-reads/queries";
import { sql } from "drizzle-orm";
import {
  decodeLedger,
  OfficerBriefing,
  requestId,
  requestStatus,
  ThreadRootId,
} from "./stores/channel-maintenance";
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
  HttpApiEndpoint.get("channelRequestCounts", "/me/channel-request-counts", {
    success: Schema.Struct({
      items: Schema.Array(Schema.Struct({ fleetId: Uuid, count: Schema.Int })),
    }),
    error: endpointErrors,
  }),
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

function countedFleets(tx: SourceTx, member: Member, only?: string) {
  return Effect.gen(function* () {
    const read = tx.backend === "postgres" ? postgresRows(tx.db) : sqliteRows(tx.db);
    const { items } = yield* readMyFleets(read, member);
    const fleets = items
      .filter((item) => item.role !== "observer" && (!only || item.id === only))
      .map((item) => item.id);
    if (!fleets.length) return { items: [] };
    const ledgers = yield* read<{ fleet: string; channel: string; requests: string }>(sql`
      select r.fleet_id as fleet, r.channel_key as channel, r.requests
      from channel_requests r where r.organisation_id=${member.organisationId}
      and r.fleet_id in (${sql.join(
        fleets.map((id) => sql`${id}`),
        sql`,`,
      )})`);
    const asks = ledgers.flatMap(({ fleet, channel, requests }) =>
      decodeLedger(requests)
        .actions.filter((ask) => ask.assigneeId === member.id)
        .map((ask) => ({ fleet, channel, ask })),
    );
    const savedIds = [...new Set(asks.flatMap(({ ask }) => ask.issueId ?? []))];
    const { decisions, fleetProjects, bindings, linked } = yield* channelRequestSources(
      tx,
      member,
      fleets,
      savedIds,
    );
    const asksByFleet = Map.groupBy(asks, ({ fleet }) => fleet);
    const decisionsByProject = Map.groupBy(decisions, (decision) => decision.projectId);
    const bindingsByIssue = new Map(bindings.map((binding) => [binding.id, binding]));
    const linkedByIssue = Map.groupBy(linked, (pull) => pull.issueId);
    return {
      items: fleets.map((fleetId) => {
        const scope = fleetProjects.get(fleetId);
        if (!scope) return { fleetId, count: 0 };
        const actions = new Set<string>();
        for (const project of scope)
          for (const decision of decisionsByProject.get(project) ?? []) actions.add(decision.id);
        for (const { channel, ask } of asksByFleet.get(fleetId) ?? []) {
          const binding = ask.issueId ? bindingsByIssue.get(ask.issueId) : undefined;
          const local = binding && scope.has(binding.projectId) ? binding : undefined;
          const status = requestStatus(
            ask,
            local,
            local ? (linkedByIssue.get(local.id) ?? []) : [],
          );
          if (status === "open" || status === "uncertain") actions.add(requestId(channel, ask.id));
        }
        return { fleetId, count: actions.size };
      }),
    };
  });
}

export function channelRequestCounts(member: Member, only?: string) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) => countedFleets({ backend: "postgres", db: tx }, member, only), {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      }),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) => countedFleets({ backend: "sqlite", db: tx }, member, only)),
      ),
  });
}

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
  const notice = JSON.stringify({ organisationId: member.organisationId, fleetId: id });
  return onBackend({
    postgres: (db) =>
      db
        .transaction(
          (tx) =>
            reconcile(
              { backend: "postgres", db: tx },
              member,
              id,
              input,
              tx.execute(sql`select pg_notify('subspace_issues', ${notice})`),
            ),
          {
            isolationLevel: "repeatable read",
          },
        )
        .pipe(Effect.retry({ times: 2, while: conflicts })),
    sqlite: ({ db, publishAfterCommit }) =>
      db.transaction((tx) =>
        reconcile({ backend: "sqlite", db: tx }, member, id, input, publishAfterCommit(notice)),
      ),
  });
}
