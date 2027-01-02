import { sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  conflict,
  fits,
  prepare,
  disposition,
  requestStatus,
  requestId,
  savedRequests,
  storeRequests,
  type Bindings,
  type RequestLedger,
  type Maintenance,
  type Publication,
} from "./channel-maintenance";
import {
  digest,
  channelStatusSources,
  requestOwner,
  type SourceTx,
} from "../channel-status-sources";
import type { Cutoff, Observations } from "./briefing-cutoff";
import { briefingExcerpt, orderShips, starbaseRollup, shipStamp } from "./starbase-rollup";
import { onBackend } from "../db/selected";
import { withExtendedStatementTimeout } from "../db";
import type { Reconciliation } from "../channel-status";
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
  writeRevision: number | null;
  maintenance: string | null;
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

const columns = sql`s.revision, s.write_revision as "writeRevision", s.maintenance, s.author, s.author_id as "authorId", s.published_at as "publishedAt",
  s.checked_at as "checkedAt", s.next_due_at as "nextDueAt", s.audience_version as "audienceVersion",
  s.fingerprint, s.headline, s.body, s.next_step as "nextStep", s.phase`;

const meta = (s: Stored): Maintenance | null => (s.maintenance ? JSON.parse(s.maintenance) : null);
const version = (s: Stored) => s.writeRevision ?? s.revision;
// Keep each part of a full-length admiral message and the scheduled batch
// represented. Leave room for separators and mark shortened text explicitly.
function excerpt(text: string, words: number, characters: number) {
  const units = Array.from(text.trim().split(/\s+/u).slice(0, words).join(" "));
  return units.length > characters || text.trim().split(/\s+/u).length > words
    ? units
        .slice(0, characters - 1)
        .join("")
        .trimEnd() + "…"
    : units.join("");
}

// The rear admiral keeps the exact editable note. Other readers see the
// scheduled result, with earlier instructions labelled and entirely optional.
function editionFor(row: Stored, member: Member): Stored {
  if (member.id === row.authorId) return row;
  const state = meta(row);
  const batch = state?.batch;
  const generated = batch?.generated;
  if (!state || !generated || !batch.bindings) return row;
  const note = [row.headline, row.body, row.nextStep].filter(Boolean).join(" ");
  const body = [generated.body, "Earlier fleet note (historical only):", note]
    .filter(Boolean)
    .join(" ");
  // A combined reader edition must still cover every quoted source.
  const dependencies = [...new Set([...state.dependencies, ...batch.bindings.dependencies])];
  const citations = [...(state.citations ?? [])];
  for (const citation of batch.bindings.citations ?? []) {
    if (!citations.some(([id, version]) => id === citation[0] && version === citation[1]))
      citations.push(citation);
  }
  const include = dependencies.length + citations.length <= 128 && fits({ ...generated, body });
  return {
    ...row,
    ...generated,
    body: include ? body : generated.body,
    maintenance: JSON.stringify({
      ...state,
      authored: false,
      issueReferences: include ? state.issueReferences : [],
      dependencies: include ? dependencies : batch.bindings.dependencies,
      citations: include ? citations : batch.bindings.citations,
    }),
  };
}

function briefing(s: Stored, facts: Facts, fleet: string, own = false) {
  const state = meta(s);
  const text = { headline: s.headline, body: s.body, nextStep: s.nextStep };
  // A signed officer edits only their own words. Readers see the batch
  // alongside it, within the same briefing budget.
  const batch = state?.batch;
  const attached = !own && state?.authored && batch?.summary && covers(facts, batch.bindings);
  if (attached) {
    const body = [s.body, batch.summary].filter(Boolean).join(" ");
    if (fits({ ...text, body })) text.body = body;
    else {
      text.headline = excerpt(s.headline, 15, 115);
      text.body = [excerpt(s.body, 12, 95), excerpt(batch.summary, 18, 145)]
        .filter(Boolean)
        .join(" ");
      text.nextStep = excerpt(s.nextStep, 15, 115);
    }
  }
  const ships = `/api/v1/fleets/${fleet}/channel-statuses`;
  const linked = batch && (!state?.authored || attached) && s.phase !== "unavailable";
  return {
    ...(linked && (batch.tracker || batch.deferred) && s.phase === "condensed"
      ? { detailsHref: "/api/v1/issues", shipDetailsHref: ships }
      : linked
        ? { detailsHref: ships }
        : {}),
    revision: s.revision,
    author: s.author,
    updatedAt: new Date(Number(s.publishedAt)).toISOString(),
    ...text,
    phase: s.phase,
    generated: !state?.authored,
  };
}

const scope = (org: string, fleet: string, key: string) => sql`
  s.organisation_id = ${org} and s.fleet_id = ${fleet} and s.channel_key = ${key}`;
const keyOf = (ship: string | null) => ship ?? "starbase";

const leaseExpired = (row: Pick<Stored, "checkedAt">, now: number) =>
  now - Number(row.checkedAt) >= 3 * minute;

export function freshness(
  s: Pick<Stored, "checkedAt" | "fingerprint" | "nextDueAt">,
  fingerprint: string,
  now: number,
) {
  if (leaseExpired(s, now)) return "unverified";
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

function officerMap(assignments: readonly { shipId: string | null; authorId: string | null }[]) {
  const officers = new Map<string | null, string | null>();
  for (const { shipId, authorId } of assignments) {
    officers.set(shipId, officers.has(shipId) ? null : authorId);
  }
  return officers;
}

function currentHeads(tx: SourceTx, org: string, fleet: string, through?: number) {
  return Effect.gen(function* () {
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
        where h.organisation_id = ${org} and h.fleet_id = ${fleet} and h.channel_key = c.key ${through === undefined ? sql`` : sql`and h.published_at<=${through}`})`);
    return new Map(latest.map((x) => [x.key, x]));
  });
}

// Stop at the first non-tracker revision, even if it is now invalid.
// Searching further back could restore a withdrawn instruction.
function captainNotes(
  tx: SourceTx,
  org: string,
  fleet: string,
  heads: Map<string, Stored>,
  now: number,
) {
  const keys = [...heads]
    .filter(([key, row]) => key !== "starbase" && meta(row)?.trackerReplacement)
    .map(([key]) => sql`(${key})`);
  if (!keys.length) return Effect.succeed(new Map<string, Stored>());
  const tracker =
    tx.backend === "postgres"
      ? sql`(h.maintenance::json ->> 'trackerReplacement')::boolean`
      : sql`json_extract(h.maintenance, '$.trackerReplacement')`;
  return Effect.map(
    rows(tx)<Stored & { key: string }>(sql`
    with channels(key) as (values ${sql.join(keys, sql`, `)})
    select c.key, ${columns} from channels c join channel_statuses s
    on s.organisation_id = ${org} and s.fleet_id = ${fleet}
    and s.channel_key = c.key and s.published_at > ${now - retention}
    and s.revision = (select max(h.revision) from channel_statuses h
      where h.organisation_id = ${org} and h.fleet_id = ${fleet}
      and h.channel_key = c.key and not coalesce(${tracker}, false))`),
    (rows) => new Map(rows.map((row) => [row.key, row])),
  );
}

function retainedNote(
  head: Stored | undefined,
  note: Stored | undefined,
  officer: string | null,
  facts: Facts,
) {
  return head?.authorId === officer &&
    head.audienceVersion === facts.audienceVersion &&
    note?.authorId === officer &&
    meta(note)?.authored &&
    valid(note, facts)
    ? note
    : undefined;
}

type Facts = {
  audienceVersion: string;
  fingerprint: string;
  dependencies: Set<string>;
  versioned: Map<string, string>;
  sourceVersion: string;
};
function covers(facts: Facts, bindings?: Bindings | null) {
  return (
    (bindings?.citations?.every(([id, version]) => facts.versioned.get(id) === version) ?? true) &&
    (bindings?.dependencies.every((key) => facts.dependencies.has(key)) ?? true)
  );
}
function valid(row: Stored, facts: Facts) {
  return row.audienceVersion === facts.audienceVersion && covers(facts, meta(row));
}
function observed(facts: Facts) {
  return digest([facts.sourceVersion, facts.fingerprint]);
}
function workVersion(facts: Facts, officer: string, revision: number | null) {
  return digest([officer, observed(facts), revision]);
}

// The private write cursor may lead the last published revision, including
// before the first briefing. It never renews the lease or consumes a tick.
function writeState(current: Stored | undefined, visible: boolean, ledger?: RequestLedger) {
  const published = current ? version(current) : 0;
  const cursor = ledger?.cursor;
  const privateVersion = cursor?.receipt.baseRevision ?? 0;
  const pending = privateVersion > published ? cursor : undefined;
  const previous = Math.max(published, privateVersion);
  return { previous, pending, base: visible || pending ? previous : null };
}

// Include only current officers with the same shared audience. A heartbeat and
// independent personal actions are not changes to the officer's narrative.
function aggregate(
  heads: Map<string, Stored>,
  officers: Map<string | null, string | null>,
  factsFor: (ship: string) => Facts,
) {
  const result = [];
  for (const [key, row] of heads) {
    if (key === "starbase") continue;
    const source = factsFor(key);
    const state = meta(row);
    if (
      officers.get(key) !== row.authorId ||
      !valid(row, source) ||
      row.fingerprint !== source.fingerprint ||
      !(state?.authored || state?.trackerReplacement)
    )
      continue;
    result.push({
      key,
      revision: row.revision,
      dependencies: state.dependencies,
      citations: state.citations ?? [],
      headline: row.headline,
      body: row.body,
      nextStep: row.nextStep,
    });
  }
  return result.sort((a, b) => a.key.localeCompare(b.key));
}

// Only the latest eligible observation of an issue can supply its earlier
// workflow state. A captain can update that evidence between fleet checks.
function observationsAt(
  heads: ReadonlyMap<string, Stored>,
  officers: ReturnType<typeof officerMap>,
  audience: string,
) {
  const prior: Observations = {};
  for (const [key, row] of [...heads].sort(
    (a, b) => Number(a[1].publishedAt) - Number(b[1].publishedAt),
  )) {
    if (
      row.audienceVersion !== audience ||
      row.authorId !== officers.get(key === "starbase" ? null : key)
    )
      continue;
    Object.assign(prior, meta(row)?.observations);
  }
  return prior;
}

// A scheduled check and its retry checks share a single observation per ship.
function snapshots(
  sources: Effect.Success<ReturnType<typeof channelStatusSources>>,
  ship: string | null,
  prior: Stored | undefined,
  boundary: Cutoff | undefined,
) {
  const previousPublication = prior ? Number(prior.publishedAt) : undefined;
  const facts = {
    ...sources.forShip(ship, previousPublication, boundary),
    previousOutcomes: prior && ship === null ? meta(prior)?.batch?.outcomes : undefined,
  };
  const checked = new Map<string, Facts>();
  const atTick = (id: string) => {
    const known = checked.get(id);
    if (known) return known;
    const snapshot = sources.forShip(id, undefined, boundary);
    checked.set(id, snapshot);
    return snapshot;
  };
  return { facts, atTick };
}

// Only a previously incomplete ship can replace its publication after the cut-off.
// Retain the full retry set until all repairs land, including across empty renewals.
function scheduledHeads(
  boundary: ReadonlyMap<string, Stored>,
  live: ReadonlyMap<string, Stored>,
  officers: ReturnType<typeof officerMap>,
  factsFor: (ship: string) => Facts,
  { tick, now, prior }: { tick: number; now: number; prior: Maintenance["retry"] },
) {
  const heads = new Map(boundary);
  const repairs = new Set(prior?.tick === tick ? prior.ships : []);
  let incomplete = false;
  for (const [key, latest] of live) {
    if (key === "starbase" || latest.authorId !== officers.get(key)) continue;
    if (repairs.has(key)) heads.set(key, latest);
    // A genuinely later publication belongs to the next scheduled batch.
    if (heads.get(key)?.revision !== latest.revision) continue;
    const state = meta(latest);
    if (!state?.authored && !state?.trackerReplacement) continue;
    const facts = factsFor(key);
    if (freshness(latest, facts.fingerprint, now) !== "current" || !valid(latest, facts)) {
      incomplete = true;
      repairs.add(key);
    }
  }
  return { heads, retry: incomplete ? { tick, ships: [...repairs] } : undefined };
}

function withShips<T extends { fingerprint: string }>(
  facts: T,
  ships: ReturnType<typeof aggregate>,
) {
  return ships.length ? { ...facts, fingerprint: digest([facts.fingerprint, ships]) } : facts;
}

type Tracker = Parameters<typeof starbaseRollup>[0] & Facts;

// A generated batch takes its instruction from the first ship at the cut-off.
// A later publication can supersede that instruction while the outcome stays valid.
function publishedStarbase(
  current: Stored,
  facts: Facts,
  ships: ReturnType<typeof aggregate>,
  state: Maintenance | null,
) {
  if (!current.nextStep || current.fingerprint === facts.fingerprint) return current;
  if (state?.authored || state?.batch?.tracker) return current;
  // Older batches without a lead stamp cannot confirm a plan after a change.
  const lead = state?.batch?.revisions?.[0];
  return lead && ships.some((ship) => shipStamp(ship) === lead)
    ? current
    : { ...current, nextStep: "" };
}

// A withdrawal must not expose an update published after the cut-off.
// Only recombine surviving revisions from this batch, without writing a cursor.
function recover(current: Stored, facts: Tracker, ships: ReturnType<typeof aggregate>) {
  const state = meta(current);
  if (
    current.audienceVersion !== facts.audienceVersion ||
    state?.authored ||
    !state?.batch?.revisions?.length ||
    facts.phase === "unavailable"
  )
    return;
  const stamps = new Set(state.batch.revisions);
  const remaining = ships.filter((ship) => stamps.has(shipStamp(ship)));
  if (!remaining.length) return;
  const summary = starbaseRollup(facts, remaining);
  if (summary.tracker) return;
  return {
    ...current,
    headline: summary.headline,
    body: summary.body,
    // A surviving headline does not promote its ship’s plan to a fleet instruction.
    nextStep: "",
    phase: "condensed",
    maintenance: JSON.stringify({
      ...state,
      batch: { ...state.batch, tracker: false, deferred: false },
    }),
  };
}

// A renewal changes the lease, never the briefing fingerprint. Check the
// live placements even when a pending tracker change excluded a ship from the roll-up.
function fleetLeaseGap(
  officers: ReadonlyMap<string | null, string | null>,
  heads: ReadonlyMap<string, Stored>,
  now: number,
) {
  if (!officers.get(null)) return true;
  const starbase = heads.get("starbase");
  const hadShips = starbase && meta(starbase)?.batch?.revisions?.length;
  for (const [ship, officer] of officers) {
    if (ship === null) continue;
    const head = heads.get(ship);
    if (!head || head.authorId !== officer) {
      if (hadShips) return true;
    } else if (leaseExpired(head, now)) return true;
  }
  return false;
}

function snapshot(tx: SourceTx, member: Member, fleet: string, now: number) {
  return Effect.gen(function* () {
    const org = member.organisationId;
    const assignments = yield* placements(tx, org, fleet);
    if (!assignments.length) return yield* missing();
    const officers = officerMap(assignments);
    const saved = yield* savedRequests(tx, org, fleet);
    const heads = yield* currentHeads(tx, org, fleet);
    // Without a publication or an officer's write token there is no work
    // summary for this channel. Requests still need their own live bindings.
    const observedChannels = [...officers].flatMap(([ship, officer]) =>
      heads.has(keyOf(ship)) ||
      (officer === member.id && member.keyCredential?.scopes.includes("api"))
        ? [ship]
        : [],
    );
    const addressedAsks = Array.from(officers, ([shipId, officer]) => {
      const ledger = saved.get(keyOf(shipId));
      if (!ledger) return [];
      const own = member.id === officer && member.keyCredential?.scopes.includes("api");
      const origin = own
        ? requestOwner(fleet, member.id, shipId === null ? "rearAdmiral" : "captain", shipId)
        : undefined;
      return ledger.actions
        .filter((ask) =>
          member.agentRank
            ? origin !== undefined && ask.origin === origin
            : ask.assigneeId === member.id,
        )
        .map((ask) => ({ ask, shipId }));
    }).flat();
    const source = yield* channelStatusSources(
      tx,
      member,
      fleet,
      addressedAsks.map(({ ask }) => ask),
      observedChannels.includes(null)
        ? undefined
        : observedChannels.filter((ship): ship is string => ship !== null),
    );
    const uncertain = new Set<string | null>();

    const actions = addressedAsks
      .flatMap(({ ask, shipId }) => {
        const status = requestStatus(ask, source.requestPulls(ask));
        if (status === "unverified" || status === "uncertain") {
          uncertain.add(shipId);
          uncertain.add(null);
        }
        return status === "open" || status === "uncertain" ? [{ ...ask, shipId }] : [];
      })
      .map(
        ({
          id,
          shipId,
          kind,
          reference,
          threadRootId,
          title,
          assigneeId,
          urgent,
          createdAt,
          reviewerLogin,
        }) => ({
          id: member.agentRank ? id : requestId(shipId, id),
          shipId,
          kind,
          reference,
          ...(threadRootId ? { threadRootId } : {}),
          title,
          urgent: urgent ?? false,
          createdAt,
          reviewerLogin,
          ...(member.agentRank ? { assigneeId } : {}),
        }),
      );
    const rollup = aggregate(heads, officers, source.forShip);
    const notes = yield* captainNotes(tx, org, fleet, heads, now);
    let pending = false;
    const items = Array.from(officers, ([shipId, officer]) => {
      const raw = heads.get(keyOf(shipId));
      const facts =
        shipId === null ? withShips(source.forShip(null), rollup) : source.forShip(shipId);
      const current = raw && shipId === null ? editionFor(raw, member) : raw;
      const visible = current && current.authorId === officer && valid(current, facts);
      const info = visible ? meta(current) : null;
      let display: Stored | undefined = visible ? current : undefined;
      if (shipId === null && current && current.authorId === officer) {
        display = visible
          ? publishedStarbase(current, facts, rollup, info)
          : recover(current, facts, rollup);
      }
      const note = retainedNote(current, notes.get(keyOf(shipId)), officer, facts);
      if (note) display = note;
      const state = writeState(current, !!visible, saved.get(keyOf(shipId)));
      const coverage = !current
        ? "empty"
        : display &&
            !uncertain.has(shipId) &&
            !facts.pulls.some((p) => p.failure) &&
            facts.phase !== "unavailable"
          ? note && !visible && !leaseExpired(current, now)
            ? "pending"
            : freshness(current, facts.fingerprint, now)
          : "unverified";
      // Fleet scheduling follows the live observation, not the age of the prose.
      if (shipId !== null && coverage === "pending") pending = true;
      return {
        shipId,
        // A renewal checks the channel, but need not publish a new revision.
        ...(display && current && current.authorId === officer
          ? { checkedAt: new Date(Number(current.checkedAt)).toISOString() }
          : {}),
        confirmed: !!(
          visible &&
          coverage === "current" &&
          current.phase !== "condensed" &&
          info?.authored &&
          info.observed === observed(facts) &&
          info.confirmedAt === state.previous
        ),
        ...(member.id === officer && member.keyCredential?.scopes.includes("api")
          ? {
              audienceVersion: source.writeAudience,
              workVersion: workVersion(facts, officer, state.previous || null),
              baseRevision: state.base,
            }
          : { baseRevision: null }),
        issueReferences: (note ? meta(note) : info)?.issueReferences ?? [],
        enabled: !!display && !!current && now - Number(current.checkedAt) < 10 * minute,
        current: display ? briefing(display, facts, fleet, member.id === officer) : null,
        // A retained captain note does not undo a verified tracker observation.
        freshness: coverage,
        actions: [
          ...facts.actions,
          ...actions.filter((a) => a.shipId === shipId || shipId === null),
        ].sort(
          (a, b) =>
            Number(b.urgent) - Number(a.urgent) ||
            a.createdAt.localeCompare(b.createdAt) ||
            a.id.localeCompare(b.id),
        ),
      } as const;
    });
    const complete = items.every((item) => item.shipId === null || item.confirmed);
    const gap = fleetLeaseGap(officers, heads, now);
    return {
      items: items.map((item) => {
        if (item.shipId !== null) return item;
        if (gap) return { ...item, confirmed: false, freshness: "unverified" as const };
        if (pending && item.freshness === "current")
          return { ...item, confirmed: false, freshness: "pending" as const };
        return complete ? item : { ...item, confirmed: false };
      }),
      source,
    };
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
    const facts = source.forShip(ship);
    const candidates = !item.current
      ? []
      : yield* rows(tx)<Stored>(sql`
      select ${columns} from channel_statuses s where ${scope(member.organisationId, fleet, keyOf(ship))}
        and s.audience_version = ${facts.audienceVersion}
        and s.revision < ${Math.min(before ?? item.current.revision, item.current.revision)}
        and s.published_at > ${now - retention}
      order by s.revision desc limit ${pageSize + 1}`);
    return {
      ...item,
      history: candidates
        .slice(0, pageSize)
        .map((row) => editionFor(row, member))
        .filter((row) => valid(row, facts))
        .map((row) => briefing(row, facts, fleet, member.id === row.authorId)),
      nextBefore: candidates.length > pageSize ? candidates[pageSize - 1]!.revision : null,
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
  if (fits(source)) {
    return { headline, body, nextStep };
  }
  return { headline: "Work updated.", body: "", nextStep: "Open details for the latest outcome." };
}

function sameBriefing(
  prior: Stored,
  metadata: Maintenance | null,
  write: Publication,
  next: Maintenance,
) {
  return (
    metadata?.authored &&
    !metadata.batch?.generated &&
    write.headline === prior.headline &&
    write.body === prior.body &&
    write.nextStep === prior.nextStep &&
    digest(next.issueReferences) === digest(metadata.issueReferences) &&
    digest(next.citations ?? []) === digest(metadata.citations ?? [])
  );
}

const denied = () =>
  Effect.fail(problem(403, "A signed request from the assigned officer is required."));

/**
 * Heartbeats never author or confirm captain text. All inputs are read in
 * the same snapshot. The revision key fences concurrent inserts and the cursor is content-based,
 * so a retry after an uncertain response cannot produce a duplicate briefing.
 */
export function reconcile<E = never>(
  tx: SourceTx,
  member: Member,
  fleet: string,
  {
    intervalMinutes: interval,
    refresh = false,
    briefing: input,
    beginTurn = false,
    expectedOfficerId,
    expectedFleetId,
    expectedShipId,
    operationId,
    baseRevision,
    audienceVersion,
    workVersion: expectedWork,
  }: Reconciliation,
  announce: Effect.Effect<unknown, E> = Effect.void,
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
    if (
      beginTurn
        ? input || refresh || baseRevision === undefined || !audienceVersion || !expectedWork
        : operationId !== undefined ||
          baseRevision !== undefined ||
          audienceVersion !== undefined ||
          expectedWork !== undefined
    )
      return yield* Effect.fail(problem(400, "Begin the turn separately."));
    const conditioned =
      expectedOfficerId !== undefined ||
      expectedFleetId !== undefined ||
      expectedShipId !== undefined;
    if (conditioned && (!expectedOfficerId || !expectedFleetId || expectedShipId === undefined))
      return yield* Effect.fail(problem(400, "Supply all three assignment fields together."));
    const ship = member.agentShipId;
    const org = member.organisationId;
    const key = keyOf(ship);
    const query = rows(tx);
    // SQLite already owns the writer slot. PostgreSQL holds the registration until commit, after
    // the organisation's row: this transaction's inserts take it KEY SHARE for their foreign keys,
    // and writers such as fleet provisioning lock it FOR UPDATE before an officer's row. KEY SHARE
    // leaves other briefings of the organisation free.
    if (tx.backend === "postgres") {
      yield* query(sql`select id from organisations where id = ${org} for key share`);
      yield* query(
        sql`select id from users where organisation_id = ${org} and id = ${member.id} for update`,
      );
    }
    // The bearer check predates this transaction. Serialise with key
    // revocation as well as changes to the officer's placement.
    const [credential] = yield* query(sql`select id from agent_credentials
      where organisation_id=${org} and user_id=${member.id}
      and id=${member.keyCredential.id} and revoked_at is null
      and ${tx.backend === "postgres" ? sql`'api'=any(scopes) for update` : sql`exists(select 1 from json_each(scopes) where value='api')`}`);
    if (!credential) return yield* denied();
    const officers = officerMap(yield* placements(tx, org, fleet));
    if (
      conditioned &&
      (expectedOfficerId?.toLowerCase() !== member.id ||
        expectedFleetId?.toLowerCase() !== fleet ||
        (expectedShipId?.toLowerCase() ?? null) !== ship ||
        officers.get(ship) !== member.id)
    )
      return yield* conflict();
    if (officers.get(ship) !== member.id) return yield* denied();
    const [prior] = yield* query<Stored>(sql`select ${columns} from channel_statuses s
      where ${scope(org, fleet, key)} order by s.revision desc limit 1`);
    const now = Date.now();
    const oldDue = prior?.nextDueAt == null ? null : Number(prior.nextDueAt);

    const ledger = (yield* savedRequests(tx, org, fleet)).get(key);
    const sources = yield* channelStatusSources(
      tx,
      member,
      fleet,
      ledger?.actions,
      ship === null ? undefined : [ship],
    );
    const due = refresh || oldDue === null || now >= oldDue;
    // A delayed tick cannot consume a ship publication after its cut-off.
    // The officer's own turn and explicit refresh always use the live view.
    const cutoff =
      ship === null && !input && !beginTurn && !refresh && oldDue !== null && due && interval
        ? deadline(now, oldDue, interval) - interval * minute
        : undefined;
    const heads =
      ship === null ? yield* currentHeads(tx, org, fleet, cutoff) : new Map<string, Stored>();
    const boundary =
      cutoff === undefined
        ? undefined
        : {
            ...(yield* sources.changesAfter(cutoff)),
            prior: observationsAt(heads, officers, sources.audienceVersion),
          };
    const { facts, atTick } = snapshots(sources, ship, prior, boundary);
    // A scheduled check needs both the boundary and live publications to
    // distinguish a missed renewal from a later, unrelated update.
    const liveHeads = cutoff === undefined ? heads : yield* currentHeads(tx, org, fleet);
    const scheduled =
      cutoff === undefined
        ? undefined
        : scheduledHeads(heads, liveHeads, officers, atTick, {
            tick: cutoff,
            now,
            prior: prior?.authorId === member.id ? meta(prior)?.retry : undefined,
          });
    const ships = aggregate(scheduled?.heads ?? heads, officers, atTick);
    const source = withShips(facts, ships);
    const visible = prior && prior.authorId === member.id && valid(prior, source);
    const metadata = visible ? meta(prior) : null;
    const rollup =
      ship === null
        ? starbaseRollup(
            facts,
            orderShips(ships, scheduled?.heads ?? heads, metadata?.batch?.revisions),
          )
        : undefined;
    const batch = rollup
      ? {
          through: cutoff ?? now,
          outcomes: rollup.outcomes,
          summary: briefingExcerpt(rollup, ships.length > 0),
          bindings: rollup.bindings,
          revisions: rollup.revisions,
          tracker: rollup.tracker,
          deferred: rollup.deferred,
        }
      : undefined;
    const { previous, base, pending } = writeState(prior, !!visible, ledger);
    const last = pending ?? metadata;
    const token = workVersion(source, member.id, previous || null);
    const turnRequest = operationId
      ? digest([
          "turn",
          operationId,
          member.id,
          interval,
          baseRevision,
          audienceVersion,
          expectedWork,
          observed(source),
        ])
      : "";
    if (
      turnRequest &&
      last?.receipt &&
      last.request === turnRequest &&
      audienceVersion === sources.writeAudience
    )
      return last.receipt;
    if (
      beginTurn &&
      (baseRevision !== base || audienceVersion !== sources.writeAudience || expectedWork !== token)
    )
      return yield* conflict();
    if (input) {
      if (input.audienceVersion !== sources.writeAudience) return yield* conflict();
      if (last?.receipt && last.request === digest(input)) return last.receipt;
      if (input.baseRevision !== base || input.workVersion !== token) return yield* conflict();
    }
    if (input?.headline && (!sources.complete || facts.phase === "unavailable"))
      return yield* Effect.fail(problem(403, "A shared audience is required to publish."));
    const write = input;
    const privateWrite = beginTurn || write?.headline === "";
    let actions = ledger?.actions ?? [];
    let next: Maintenance | null = null;
    if (write) {
      const { actions: updated, maintenance } = yield* prepare(
        tx,
        {
          org,
          fleet,
          readers: sources.readers,
          personalTargets: sources.personalTargets,
          origin: sources.requestOwner(member.id),
          decisions: source.decisions,
          work: source.work,
          authoredPulls: source.pulls,
          capacityPulls: sources.linked,
          citationVersions: source.versioned,
        },
        write,
        actions,
        previous + 1,
        now,
      );
      actions = updated;
      next = {
        ...maintenance,
        observed: observed(source),
        dependencies: source.authoredDependencies(maintenance.issueReferences),
      };
    }
    // Readers follow the live view, whatever a scheduled batch covers. Captains
    // announce their own briefings, so this leaves the ships' revisions out.
    const current = cutoff === undefined ? facts : sources.forShip(ship);
    // The bindings predate this write, which has just checked what it adds.
    const written = new Set(write?.actions?.map((a) => a.id.toLowerCase()));
    const seen = digest([
      observed(current),
      actions.map((a) =>
        written.has(a.id)
          ? disposition(a, sources.linked)
          : requestStatus(a, sources.requestPulls(a)),
      ),
    ]);
    if (privateWrite) {
      const receipt = {
        changed: false as const,
        revision: visible ? prior.revision : null,
        nextDueAt: oldDue === null ? null : new Date(oldDue).toISOString(),
        baseRevision: previous + 1,
        workVersion: workVersion(source, member.id, previous + 1),
        audienceVersion: sources.writeAudience,
      };
      yield* storeRequests(tx, org, fleet, ship, {
        actions,
        seen,
        cursor: { request: next?.request ?? turnRequest, receipt },
      });
      yield* announce;
      return receipt;
    }
    // Re-render a legacy overflow once even if the ship inputs are unchanged.
    const material =
      source.fingerprint !== prior?.fingerprint ||
      rollup?.reported ||
      (rollup?.deferred && !metadata?.batch?.deferred) ||
      (rollup?.phase === "condensed" && prior?.phase !== "condensed");
    // Give the captain a chance to publish first. Only two consecutive renewals
    // of the same changed tracker outcome can retire a confirmed ship briefing.
    // A turn start or private write moves the cursor beyond confirmedAt.
    const pendingOutcome =
      !write &&
      ship !== null &&
      material &&
      metadata?.authored &&
      metadata.confirmedAt === previous &&
      sources.complete &&
      source.phase !== "unavailable" &&
      !source.pulls.some((pull) => pull.failure)
        ? source.fingerprint
        : undefined;
    const replace = pendingOutcome !== undefined && metadata?.pendingOutcome === pendingOutcome;
    const changed =
      !visible ||
      (write && next
        ? material || !sameBriefing(prior, metadata, write, next)
        : material && due && (!metadata?.authored || ship === null || replace));
    const revision = (prior?.revision ?? 0) + (changed ? 1 : 0);
    // Every write advancing the cursor must touch the same row. Otherwise
    // concurrent first renewals and private turns can both claim version 1
    // on separate PostgreSQL snapshots without triggering a retry.
    if (changed || write) yield* storeRequests(tx, org, fleet, ship, { actions, seen });
    else if (ledger?.seen !== seen)
      yield* storeRequests(tx, org, fleet, ship, { ...ledger, actions, seen });
    const writeRevision = previous + Number(changed || !!write);
    // A ship can stay offline across several intervals. Hold only the most
    // recent tick so the rest of the fleet still advances on schedule.
    // An officer edit leaves the outstanding check untouched.
    const retry = write ? metadata?.retry : scheduled?.retry;
    const nextDue =
      interval === undefined ? null : (retry?.tick ?? deadline(now, oldDue, interval));
    const nextDueAt = nextDue === null ? null : new Date(nextDue).toISOString();
    // A scheduled batch can cover an older cut-off than the work visible
    // to the next officer edit. Issue the same write tokens as a live GET.
    const live =
      conditioned && cutoff !== undefined
        ? withShips(current, aggregate(liveHeads, officers, sources.forShip))
        : source;
    const receipt = {
      changed,
      revision,
      nextDueAt,
      ...(conditioned || input
        ? {
            baseRevision: writeRevision,
            workVersion: workVersion(live, member.id, writeRevision),
            audienceVersion: sources.writeAudience,
          }
        : {}),
    };
    if (next) {
      next.observations = source.observations();
      next.receipt = receipt;
      next.retry = retry;
      next.batch =
        material || !metadata?.batch || metadata.batch.generated ? batch : metadata.batch;
    }
    if (changed) {
      const preserve = visible && metadata?.authored && !write && ship === null;
      const text = write ? write : preserve ? prior : fitBriefing(rollup ?? source);
      // A removed tracker-only dependency must not withdraw the officer's note.
      const retain =
        !visible && prior && !write && ship !== null && meta(prior)?.trackerReplacement
          ? retainedNote(
              prior,
              (yield* captainNotes(tx, org, fleet, new Map([[key, prior]]), now)).get(key),
              member.id,
              source,
            )
          : undefined;
      const state: Maintenance = next ?? {
        retry,
        authored: !!preserve,
        observations: source.observations(),
        trackerReplacement: replace || metadata?.trackerReplacement || !!retain,
        request: "",
        issueReferences: preserve ? metadata.issueReferences : [],
        confirmedAt: null,
        observed: observed(source),
        dependencies: preserve
          ? metadata.dependencies
          : ships.length && batch
            ? batch.bindings.dependencies
            : [...source.dependencies],
        citations: preserve ? metadata.citations : batch?.bindings.citations,
      };
      // Do not revive a historical instruction after the last ship withdraws.
      if (preserve && batch && rollup && (batch.summary || metadata.batch?.generated)) {
        const { headline, body, nextStep } = rollup;
        state.batch = { ...batch, generated: { headline, body, nextStep } };
      } else state.batch = batch;
      yield* query(sql`insert into channel_statuses
        (organisation_id, fleet_id, ship_id, channel_key, revision, author_id, author, published_at,
         checked_at, next_due_at, audience_version, fingerprint, phase, headline, body, next_step, write_revision, maintenance)
        values (${org},${fleet},${ship},${key},${revision},${member.id},${member.displayName},${now},
         ${now},${nextDue},${source.audienceVersion},${source.fingerprint},${rollup?.phase ?? source.phase},
         ${text.headline},${text.body},${text.nextStep},${writeRevision},${state ? JSON.stringify(state) : null}) returning revision`);
    } else {
      const maintenance =
        next ??
        (metadata &&
        (metadata.pendingOutcome !== pendingOutcome ||
          digest(metadata.retry ?? null) !== digest(retry ?? null))
          ? { ...metadata, pendingOutcome, retry }
          : null);
      // Officers renew every minute. Leave the long maintenance text out of a
      // quiet renewal: PostgreSQL stores a copy of every value it is given.
      yield* query(sql`update channel_statuses set checked_at=${now}, next_due_at=${nextDue}
        ${next ? sql`, write_revision=${writeRevision}` : sql``}
        ${maintenance ? sql`, maintenance=${JSON.stringify(maintenance)}` : sql``}
        where organisation_id=${org} and fleet_id=${fleet} and channel_key=${key}
        and revision=${revision} returning revision`);
      // Nothing that readers see has changed. A late officer still announces,
      // as readers may have seen the lease expire before this check commits.
      if (
        !maintenance &&
        ledger?.seen === seen &&
        nextDue === oldDue &&
        now - Number(prior.checkedAt) < 2 * minute
      )
        return receipt;
    }
    yield* announce;
    return receipt;
  });
}

// Preserve revision and timestamps as content-free tombstones. The current
// record and outstanding requests are independent of historical retention.
export const purgeChannelHistory = Effect.suspend(() => {
  const statement = sql`update channel_statuses as s set author='',headline='',body='',next_step='',maintenance=null,phase='',fingerprint='',audience_version='',write_revision=null
 where s.published_at<=${Date.now() - retention} and s.audience_version<>''
 and exists(select 1 from channel_statuses h where h.organisation_id=s.organisation_id and h.fleet_id=s.fleet_id and h.channel_key=s.channel_key and h.revision>s.revision)`;
  return onBackend({
    postgres: (db) => withExtendedStatementTimeout(db, (tx) => tx.execute(statement)),
    sqlite: ({ db }) => db.run(statement),
  }).pipe(Effect.asVoid);
});
