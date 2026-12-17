import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { channelStatusSources, type SourceTx } from "../channel-status-sources";
import type { Member } from "../identity";
import { problem } from "../problems";
import { postgresRows, sqliteRows } from "./fleet-reads/queries";

const rows = (tx: SourceTx) =>
  tx.backend === "postgres" ? postgresRows(tx.db) : sqliteRows(tx.db);
const minute = 60_000;
const retention = 30 * 24 * 60 * minute;
const pageSize = 20;
type Stored = {
  revision: number;
  author: string;
  authorId: string;
  publishedAt: string | number;
  checkedAt: string | number;
  nextDueAt: string | number | null;
  audienceVersion: string;
  fingerprint: string;
  headline: string;
  body: string;
  nextStep: string;
  phase: string;
};

const columns = sql`s.revision, s.author, s.author_id as "authorId", s.published_at as "publishedAt",
  s.checked_at as "checkedAt", s.next_due_at as "nextDueAt", s.audience_version as "audienceVersion",
  s.fingerprint, s.headline, s.body, s.next_step as "nextStep", s.phase`;

const briefing = (s: Stored) => ({
  revision: s.revision,
  author: s.author,
  updatedAt: new Date(Number(s.publishedAt)).toISOString(),
  headline: s.headline,
  body: s.body,
  nextStep: s.nextStep,
  phase: s.phase,
  generated: true,
});

const scope = (org: string, fleet: string, key: string) => sql`
  s.organisation_id = ${org} and s.fleet_id = ${fleet} and s.channel_key = ${key}`;
const keyOf = (ship: string | null) => ship ?? "starbase";

export function freshness(
  s: Pick<Stored, "checkedAt" | "fingerprint" | "nextDueAt">,
  fingerprint: string,
  now: number,
) {
  if (now - Number(s.checkedAt) >= 3 * minute) return "unverified";
  if (s.fingerprint === fingerprint) return "current";
  if (s.nextDueAt !== null && now >= Number(s.nextDueAt) + 5 * minute) return "stale";
  return "pending";
}

// Resolve current placements inside the same snapshot as the live actions and history.
// The registration, not a nick or a client-supplied ship, determines the channel.
function placements(tx: SourceTx, org: string, fleet: string) {
  return rows(tx)<{ shipId: string | null; authorId: string | null }>(sql`
    with channels as (
      select null as ship_id from fleets where organisation_id = ${org} and id = ${fleet}
      union all
      select id from ships where organisation_id = ${org} and fleet_id = ${fleet}
    )
    select c.ship_id as "shipId", u.id as "authorId"
    from channels c left join users u on u.organisation_id = ${org} and u.agent_fleet_id = ${fleet}
      and u.active = ${tx.backend === "postgres" ? true : 1}
      and ((u.agent_rank = 'rearAdmiral' and c.ship_id is null and u.agent_ship_id is null)
        or (u.agent_rank = 'captain' and c.ship_id = u.agent_ship_id))
    order by c.ship_id nulls first`);
}

const missing = () => Effect.fail(problem(404, "Channel unavailable."));

function snapshot(tx: SourceTx, member: Member, fleet: string, now: number) {
  return Effect.gen(function* () {
    const org = member.organisationId;
    const assignments = yield* placements(tx, org, fleet);
    if (!assignments.length) return yield* missing();
    const officers = new Map<string | null, string | null>();
    for (const { shipId, authorId } of assignments) {
      officers.set(shipId, officers.has(shipId) ? null : authorId);
    }
    const source = yield* channelStatusSources(tx, member, fleet);
    // One descending primary-key lookup per registered channel, independent of history length.
    const latest = yield* rows(tx)<Stored & { key: string }>(sql`
      with channels as (
        select 'starbase' as key
        union all
        select cast(id as text) from ships where organisation_id = ${org} and fleet_id = ${fleet}
      )
      select c.key, ${columns} from channels c join channel_statuses s
      on s.organisation_id = ${org} and s.fleet_id = ${fleet} and s.channel_key = c.key and
      s.revision = (select max(h.revision) from channel_statuses h
        where h.organisation_id = ${org} and h.fleet_id = ${fleet} and h.channel_key = c.key)`);
    const heads = new Map(latest.map((x) => [x.key, x]));
    const items = Array.from(officers, ([shipId, officer]) => {
      const current = heads.get(keyOf(shipId));
      const facts = source.forShip(shipId);
      const visible =
        current &&
        current.authorId === officer &&
        current.audienceVersion === facts.audienceVersion;
      return {
        shipId,
        enabled: !!visible && now - Number(current.checkedAt) < 10 * minute,
        current: visible ? briefing(current) : null,
        freshness: !current
          ? ("empty" as const)
          : visible && facts.phase !== "unavailable"
            ? freshness(current, facts.fingerprint, now)
            : ("unverified" as const),
        actions: facts.actions,
      } as const;
    });
    return { items, source };
  });
}

export function readFleet(tx: SourceTx, member: Member, fleet: string) {
  return Effect.map(snapshot(tx, member, fleet, Date.now()), ({ items }) => ({ items }));
}

export function readChannel(
  tx: SourceTx,
  member: Member,
  fleet: string,
  ship: string | null,
  before?: number,
) {
  return Effect.gen(function* () {
    const now = Date.now();
    const { items, source } = yield* snapshot(tx, member, fleet, now);
    const item = items.find((row) => row.shipId === ship);
    if (!item) return yield* missing();
    const history = !item.current
      ? []
      : yield* rows(tx)<Stored>(sql`
      select ${columns} from channel_statuses s where ${scope(member.organisationId, fleet, keyOf(ship))}
        and s.audience_version = ${source.forShip(ship).audienceVersion}
        and s.revision < ${Math.min(before ?? item.current.revision, item.current.revision)}
        and s.published_at > ${now - retention}
      order by s.revision desc limit ${pageSize + 1}`);
    return {
      ...item,
      history: history.slice(0, pageSize).map(briefing),
      nextBefore: history.length > pageSize ? history[pageSize - 1]!.revision : null,
    };
  });
}

/** Keep the old deadline when the interval changes. One reconciliation covers all missed ticks. */
export function deadline(now: number, previous: number | null, minutes: number) {
  const width = minutes * minute;
  if (previous === null) return now + width;
  if (previous > now) return previous;
  return previous + (Math.floor((now - previous) / width) + 1) * width;
}

export function fitBriefing(source: { headline: string; body: string; nextStep: string }) {
  const { headline, body, nextStep } = source;
  const text = [headline, body, nextStep].filter(Boolean).join(" ");
  if (Array.from(text).length <= 480 && text.trim().split(/\s+/u).length <= 60) {
    return { headline, body, nextStep };
  }
  return { headline: "Work updated.", body: "", nextStep: "Open details for the latest outcome." };
}

const denied = () =>
  Effect.fail(problem(403, "A signed request from the assigned officer is required."));

/**
 * The write input is a request to check, never text or a client cursor. All inputs are read in
 * the same snapshot. The revision key fences concurrent inserts and the cursor is content-based,
 * so a retry after an uncertain response cannot produce a duplicate briefing.
 */
export function reconcile(
  tx: SourceTx,
  member: Member,
  fleet: string,
  interval?: number,
  refresh = false,
) {
  return Effect.gen(function* () {
    if (
      !member.keyCredential?.scopes.includes("api") ||
      member.agentFleetId !== fleet ||
      !(
        (member.agentRank === "captain" &&
          member.agentShipId &&
          interval === undefined &&
          !refresh) ||
        (member.agentRank === "rearAdmiral" && !member.agentShipId && interval !== undefined)
      )
    ) {
      return yield* denied();
    }
    const ship = member.agentShipId;
    const org = member.organisationId;
    const key = keyOf(ship);
    const query = rows(tx);
    // SQLite already owns the writer slot. PostgreSQL holds the registration until commit.
    if (tx.backend === "postgres") {
      yield* query(
        sql`select id from users where organisation_id = ${org} and id = ${member.id} for update`,
      );
    }
    const assigned = (yield* placements(tx, org, fleet)).filter((row) => row.shipId === ship);
    if (assigned.length !== 1 || assigned[0]?.authorId !== member.id) return yield* denied();
    const [prior] = yield* query<Stored>(sql`select ${columns} from channel_statuses s
      where ${scope(org, fleet, key)} order by s.revision desc limit 1`);
    const now = Date.now();
    const oldDue = prior?.nextDueAt == null ? null : Number(prior.nextDueAt);
    const nextDue = interval === undefined ? null : deadline(now, oldDue, interval);
    const nextDueAt = nextDue === null ? null : new Date(nextDue).toISOString();
    const source = (yield* channelStatusSources(tx, member, fleet)).forShip(
      ship,
      prior ? Number(prior.publishedAt) : undefined,
    );
    const changed =
      !prior ||
      prior.authorId !== member.id ||
      prior.audienceVersion !== source.audienceVersion ||
      (source.fingerprint !== prior.fingerprint && (refresh || oldDue === null || now >= oldDue));
    const revision = (prior?.revision ?? 0) + (changed ? 1 : 0);
    if (changed) {
      const text = fitBriefing(source);
      yield* query(sql`insert into channel_statuses
        (organisation_id, fleet_id, ship_id, channel_key, revision, author_id, author, published_at,
         checked_at, next_due_at, audience_version, fingerprint, phase, headline, body, next_step)
        values (${org},${fleet},${ship},${key},${revision},${member.id},${member.displayName},${now},
         ${now},${nextDue},${source.audienceVersion},${source.fingerprint},${source.phase},
         ${text.headline},${text.body},${text.nextStep}) returning revision`);
    } else {
      yield* query(sql`update channel_statuses set checked_at=${now}, next_due_at=${nextDue}
        where organisation_id=${org} and fleet_id=${fleet} and channel_key=${key}
        and revision=${revision} returning revision`);
    }
    yield* query(sql`delete from channel_statuses where organisation_id=${org} and fleet_id=${fleet}
        and channel_key=${key} and revision < ${revision} and published_at <= ${now - retention}
        returning revision`);
    return { changed, revision, nextDueAt };
  });
}
