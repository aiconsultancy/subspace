import { sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SourceTx } from "../channel-status-sources";
import { postgresRows, sqliteRows } from "./fleet-reads/queries";

// Stored under the same opaque issue, ship and reference binding as the outcome
// ledger. Kept separately because a deferred announcement is not an observation.
export type Observation = {
  phase: string;
  blocked: number;
  lastClosure: string | null;
  reopenedAt: number | string | null;
  sortAt: number;
};

export type Observations = Record<string, Observation>;
const observationLimit = 128;

export function changesAfter(tx: SourceTx, org: string, projects: readonly string[], tick: number) {
  const read = tx.backend === "postgres" ? postgresRows(tx.db) : sqliteRows(tx.db);
  const ceiling = tx.backend === "postgres" ? new Date(tick).toISOString() : tick;
  const scope = sql.join(
    projects.map((id) => sql`${id}`),
    sql`,`,
  );
  return Effect.gen(function* () {
    const issues = new Set<string>();
    const dependants = new Set<string>();
    if (projects.length) {
      // Match work()'s shared project scope. Prerequisites may be unassigned,
      // assigned to another fleet or archived. A deleted edge leaves its
      // target in the activity recorded on the editing endpoint.
      // Keep JSON strings quoted so a malformed field is ignored as a scalar.
      // CROSS JOIN keeps SQLite on one indexed activity range per late issue.
      const rows = yield* read<{ id: string; target: string | null; removed: string | null }>(sql`
        with late as (
          select id from issues where organisation_id = ${org}
          and project_id in (${scope}) and updated_at > ${ceiling}
        )
        select l.id, r.target_id as target, null as removed from late l
        left join issue_relations r on r.organisation_id = ${org} and r.source_id = l.id and r.kind = 'blocks'
        union all
        select l.id, null, cast(a.data -> 'removedIssueIds' as text) from late l
        cross join issue_activity a
        where a.organisation_id = ${org} and a.issue_id = l.id
          and a.created_at > ${ceiling} and a.kind = 'issue.changed'
          and a.data ->> 'removedIssueIds' is not null`);
      for (const { id, target, removed } of rows) {
        issues.add(id);
        if (target) dependants.add(target);
        if (removed) {
          const targets: unknown = JSON.parse(removed);
          if (Array.isArray(targets))
            for (const other of targets) if (typeof other === "string") dependants.add(other);
        }
      }
    }
    return { issues, dependants };
  });
}

export type Cutoff = {
  issues: ReadonlySet<string>;
  dependants: ReadonlySet<string>;
  prior: Observations;
};

const closed = new Set(["completed", "canceled", "duplicate"]);

// Keep recent open work first, then recent closures. Walk the chronological
// list backwards without changing the order used to render the briefing.
export function observeWork(items: readonly (Observation & { key: string })[]) {
  const observations: Observations = {};
  let remaining = observationLimit;
  for (const terminal of [false, true]) {
    for (let i = items.length - 1; i >= 0; i--) {
      const { key, phase, blocked, sortAt, lastClosure, reopenedAt } = items[i]!;
      if (closed.has(phase) !== terminal) continue;
      observations[key] = { phase, blocked, sortAt, lastClosure, reopenedAt };
      if (--remaining === 0) return observations;
    }
  }
  return observations;
}

export function atCutoff<T extends Observation & { id: string; key: string }>(
  items: readonly T[],
  cutoff: Cutoff,
) {
  // Start with live, authorised bindings only. A move, a reassignment or
  // a missing observation must never resurrect an old reference.
  const result: T[] = [];
  for (const item of items) {
    const old = cutoff.prior[item.key];
    if (cutoff.issues.has(item.id)) {
      if (old) result.push({ ...item, ...old });
    } else if (cutoff.dependants.has(item.id) && !closed.has(item.phase)) {
      // Closed work has no blocker flag to restore on a later reopen.
      if (old && !closed.has(old.phase)) result.push({ ...item, blocked: old.blocked });
    } else result.push(item);
  }
  return result.sort((a, b) => a.sortAt - b.sortAt || a.id.localeCompare(b.id));
}
