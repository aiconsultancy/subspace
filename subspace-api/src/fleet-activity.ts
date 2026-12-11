import { sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { onBackend } from "./db/selected";
import { isAdministrator, type Member } from "./identity";
import { cursorAfter, cursorAnchor } from "./paging";
import { problem } from "./problems";
import { Line, NullableString, PageQuery, Timestamp, Uuid, isUuid } from "./validation";

const Kind = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9.-]{0,79}$/u));
const Outcome = Schema.Literals(["ready", "waiting", "failed", "info"]);
const fields = {
  id: Uuid,
  kind: Kind,
  outcome: Outcome,
  subject: Schema.NullOr(Line(160)),
  summary: Line(300),
};

export const FleetActivityWrite = Schema.Struct(fields);
export const FleetActivity = Schema.Struct({
  ...fields,
  actorId: Uuid,
  actorName: NullableString,
  occurredAt: Timestamp,
});
export const FleetActivityQuery = Schema.Struct({
  ...PageQuery,
  kind: Schema.optional(Kind),
  outcome: Schema.optional(Outcome),
  subject: Schema.optional(Line(160)),
});

type Event = typeof FleetActivityWrite.Type;
type Filters = typeof FleetActivityQuery.Type;
type Row = Event & { actorId: string; actorName: string; occurredAtMs: number | string };

/** One of a fleet's agents, on a signed connection, reports an event for its own fleet. */
export const recordFleetActivity = Effect.fnUntraced(function* (member: Member, event: Event) {
  const fleet = member.agentFleetId?.toLowerCase();
  if (!member.agentRank || !fleet || !member.keyCredential)
    return yield* Effect.fail(
      problem(
        403,
        "Fleet activity must be reported by one of the fleet's agents using a signed Subspace connection.",
      ),
    );

  const organisation = member.organisationId.toLowerCase();
  const actor = member.id.toLowerCase();
  const id = event.id.toLowerCase();
  const statement = sql`insert into fleet_activity
    (organisation_id, fleet_id, id, actor_id, actor_name, kind, outcome, subject, summary, occurred_at_ms)
    select organisation_id, agent_fleet_id, ${id}, id, display_name,
      ${event.kind}, ${event.outcome}, ${event.subject}, ${event.summary}, ${Date.now()}
    from users where organisation_id = ${organisation} and id = ${actor}
      and agent_fleet_id = ${fleet} and agent_rank is not null and active
    on conflict (organisation_id, fleet_id, id) do nothing`;
  const reporter = sql`select actor_id as "actorId" from fleet_activity
    where organisation_id = ${organisation} and fleet_id = ${fleet} and id = ${id}`;
  const [recorded] = yield* onBackend({
    postgres: (db) =>
      Effect.gen(function* () {
        yield* db.execute(statement);
        return yield* db.execute<{ actorId: string }>(reporter, "objects");
      }),
    sqlite: ({ db }) =>
      Effect.gen(function* () {
        yield* db.run(statement);
        return yield* db.all<{ actorId: string }>(reporter);
      }),
  });
  // A retry by the same agent is a no-op; an ID another agent already used is refused.
  if (recorded && recorded.actorId.toLowerCase() !== actor)
    return yield* Effect.fail(
      problem(409, "Another of the fleet's agents already reported an event with this ID."),
    );
});

export function listFleetActivity(member: Member, fleetId: string, filters: Filters) {
  return Effect.gen(function* () {
    const fleet = fleetId.toLowerCase();
    if (!isAdministrator(member) && member.agentFleetId?.toLowerCase() !== fleet)
      return yield* Effect.fail(
        problem(403, "Fleet activity is available to its agents and organisation administrators."),
      );

    const organisation = member.organisationId.toLowerCase();
    const scope = {
      organisation,
      fleet,
      kind: filters.kind,
      outcome: filters.outcome,
      subject: filters.subject,
    };
    const anchor = yield* cursorAnchor(scope, filters.cursor);
    const [millis, id, extra] = anchor?.split("|") ?? [];
    const time = Number(millis);
    if (
      anchor !== undefined &&
      (!Number.isSafeInteger(time) || time < 0 || !id || !isUuid(id) || extra !== undefined)
    )
      return yield* Effect.fail(problem(400, "The fleet activity cursor is invalid."));

    const limit = filters.limit ?? 50;
    const exists = sql`select id from fleets where organisation_id = ${organisation} and id = ${fleet}`;
    const query = sql`select id, actor_id as "actorId", actor_name as "actorName", kind, outcome,
      subject, summary, occurred_at_ms as "occurredAtMs"
      from fleet_activity where organisation_id = ${organisation} and fleet_id = ${fleet}
      ${filters.kind ? sql`and kind = ${filters.kind}` : sql.empty()}
      ${filters.outcome ? sql`and outcome = ${filters.outcome}` : sql.empty()}
      ${filters.subject ? sql`and subject = ${filters.subject}` : sql.empty()}
      ${id ? sql`and (occurred_at_ms, id) < (${time}, ${id})` : sql.empty()}
      order by occurred_at_ms desc, id desc limit ${limit + 1}`;
    const rows = yield* onBackend({
      postgres: (db) =>
        Effect.gen(function* () {
          if (!(yield* db.execute(exists, "objects")).length)
            return yield* Effect.fail(problem(404, "Fleet not found."));
          return yield* db.execute<Row>(query, "objects");
        }),
      sqlite: ({ db }) =>
        Effect.gen(function* () {
          if (!(yield* db.all(exists)).length)
            return yield* Effect.fail(problem(404, "Fleet not found."));
          return yield* db.all<Row>(query);
        }),
    });
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return {
      items: items.map(({ occurredAtMs, ...row }) => ({
        ...row,
        occurredAt: new Date(Number(occurredAtMs)).toISOString(),
      })),
      nextCursor:
        last && rows.length > limit ? cursorAfter(scope, `${last.occurredAtMs}|${last.id}`) : null,
    };
  });
}
