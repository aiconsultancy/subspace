import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "./db";
import type { SqliteDatabase } from "./db/sqlite";
import { isAdministrator, type Member } from "./identity";
import { directFleetIds, initiativeLineage } from "./initiative-access";
import { problem } from "./problems";
import { readAuthority } from "./stores/fleet-access";
import { postgresRows, sqliteRows } from "./stores/fleet-reads/queries";
import { postgresInitiativeAuthorisation } from "./stores/initiative-access/postgres";
import { sqliteInitiativeAuthorisation } from "./stores/initiative-access/sqlite";
import { visibleProject, type InitiativePolicy } from "./stores/initiative-access/policy";
import { decisionApprovalReadsPostgres } from "./stores/decision-access/postgres";
import { decisionApprovalReadsSqlite } from "./stores/decision-access/sqlite";
import { canAnswerDecisionWith } from "./stores/decision-access/policy";
import { rowData } from "./stores/decision-reads/postgres";
import { rowDataSqlite } from "./stores/decision-reads/sqlite";

export type SourceTx =
  | { backend: "postgres"; db: (typeof Database)["Service"] }
  | { backend: "sqlite"; db: Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0] };

const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const ids = (values: string[]) =>
  sql.join(
    values.map((id) => sql`${id}`),
    sql`,`,
  );
type Project = { id: string; initiativeId: string };
type Grant = { userId: string; initiativeId: string | null; projectId: string | null };
type Outcome = {
  id: string;
  shipId: string | null;
  reference: string;
  phase: string;
  blocked: number;
  lastClosure?: string | null;
  reopenedAt?: number | string | null;
};
type Request = {
  id: string;
  shipId: string | null;
  reference: string;
  title: string;
  urgent: boolean;
  createdAt: string;
  kind: string;
};

function routedInitiatives(policy: InitiativePolicy, fleet: string) {
  const routed = new Map<string, string[]>();
  for (const id of policy.rows.keys()) {
    const branch = initiativeLineage(id, policy.rows);
    const owner = branch.find((node) => directFleetIds(node).length);
    if (owner && directFleetIds(owner).includes(fleet) && !branch.some((node) => node.archived))
      routed.set(
        id,
        branch.map((node) => node.id),
      );
  }
  return routed;
}

// A project grant can give someone a narrower view than their colleagues.
// Compute the intersection once per fleet, never from the publishing officer's
// own access alone. The read path still intersects this set with the caller's live policy.
export function sharedProjects(
  projects: Project[],
  routes: Map<string, string[]>,
  grants: readonly Grant[],
) {
  const readers = new Map<string, Set<string>>();
  for (const grant of grants) {
    const access = readers.get(grant.userId) ?? new Set<string>();
    for (const project of projects) {
      if (
        grant.projectId === project.id ||
        (grant.initiativeId && routes.get(project.initiativeId)?.includes(grant.initiativeId))
      )
        access.add(project.id);
    }
    readers.set(grant.userId, access);
  }
  return projects.filter((p) => [...readers.values()].every((access) => access.has(p.id)));
}

function audience(tx: SourceTx, actor: Member, policy: InitiativePolicy, fleet: string) {
  return Effect.gen(function* () {
    const org = actor.organisationId;
    const read = tx.backend === "postgres" ? postgresRows(tx.db) : sqliteRows(tx.db);
    const allowed = actor.agentRank
      ? actor.agentFleetId === fleet
      : (yield* readAuthority(read, fleet, { user: actor.id }))?.role;
    if (!allowed) return yield* Effect.fail(problem(404, "Channel unavailable."));
    const routes = routedInitiatives(policy, fleet);
    const projects = routes.size
      ? yield* read<Project>(sql`
      select id, initiative_id as "initiativeId" from projects
      where organisation_id = ${org} and archived_at is null
        and initiative_id in (${ids([...routes.keys()])}) order by id`)
      : [];
    const visible = projects.filter((p) => visibleProject(policy, p));
    if (
      policy.mode === "scoped" &&
      !visible.length &&
      ![...routes.keys()].some((id) => policy.grants.has(id)) &&
      !(actor.agentRank && actor.agentFleetId === fleet) &&
      !isAdministrator(actor)
    )
      return yield* Effect.fail(problem(404, "Channel unavailable."));
    if (policy.mode !== "scoped" || !projects.length)
      return {
        visible,
        shared: visible,
      };
    const ancestors = ids([...new Set([...routes.values()].flat())]);
    // Only humans with fleet access can narrow the common audience. Officers
    // in this fleet inherit its projects and agents from other fleets cannot read.
    // Include administrators whose token limits them to member access.
    const grants = yield* read<Grant>(sql`
      with grants as (
      select m.user_id, m.initiative_id, null as project_id
      from initiative_memberships m where m.organisation_id = ${org} and m.initiative_id in (${ancestors})
      union select user_id, null, project_id from project_memberships
        where organisation_id = ${org} and project_id in (${ids(projects.map((p) => p.id))})
      union select i.owner_id, i.id, null from initiatives i
        join users owner on owner.organisation_id = i.organisation_id and owner.id = i.owner_id
        where i.organisation_id = ${org} and i.id in (${ancestors}) and owner.agent_rank is null
      )
      select g.user_id as "userId", g.initiative_id as "initiativeId", g.project_id as "projectId"
      from grants g join users u on u.organisation_id = ${org} and u.id = g.user_id
      left join fleet_access a on a.fleet_id = ${fleet}
      left join fleet_access_grants f on f.fleet_id = ${fleet} and f.user_id = u.id
      where u.active and u.agent_rank is null and (a.all_members_observer or f.role is not null)
        and (u.role <> 'admin' or u.token_role = 'member')`);
    const shared = sharedProjects([...projects], routes, grants).filter((p) =>
      visibleProject(policy, p),
    );
    return { visible, shared };
  });
}

function work(tx: SourceTx, org: string, fleet: string, projects: readonly Project[]) {
  const read = tx.backend === "postgres" ? postgresRows(tx.db) : sqliteRows(tx.db);
  const scope = ids(projects.map((p) => p.id));
  return read<Outcome>(sql`
    select i.id, i.identifier as reference, u.agent_ship_id as "shipId", w.type as phase,
      reopened.id as "lastClosure",
      ${tx.backend === "postgres" ? sql`floor(extract(epoch from reopened.created_at) * 1000)` : sql`reopened.created_at`} as "reopenedAt",
      case when w.type in ('started','unstarted','backlog','triage') and exists (
        select 1 from issue_relations r
        join issues b on b.organisation_id=r.organisation_id and b.id=r.source_id
        join workflow_states s on s.organisation_id=b.organisation_id and s.id=b.state_id
        where r.organisation_id=i.organisation_id and r.target_id=i.id and r.kind='blocks'
          and b.archived_at is null and b.project_id in (${scope})
          and s.type not in ('completed','canceled','duplicate')
      ) then 1 else 0 end as blocked
    from issues i join users u on u.organisation_id=i.organisation_id and u.id=i.assignee_id
    join workflow_states w on w.organisation_id=i.organisation_id and w.id=i.state_id
    left join issue_activity reopened on reopened.organisation_id=i.organisation_id and reopened.id=(
      select event.id from issue_activity event
       join workflow_states closed on closed.organisation_id = event.organisation_id
         and closed.project_id = i.project_id and cast(closed.id as text) = (event.data ->> 'previousStateId')
       where event.organisation_id = i.organisation_id and event.issue_id = i.id
         and event.kind = 'issue.changed' and closed.type in ('completed','canceled','duplicate')
       order by event.created_at desc, event.id desc limit 1)
    where i.organisation_id=${org} and i.archived_at is null and i.type='issue'
      and i.project_id in (${scope}) and u.agent_fleet_id=${fleet}
    order by coalesce(i.completed_at, i.canceled_at, i.created_at), i.id`);
}

// Resolve approval eligibility through the same rules as the decision detail.
// Only typed references from the visible project set can enter the personal list.
function requests(
  tx: SourceTx,
  actor: Member,
  policy: InitiativePolicy,
  projects: Project[],
  fleet: string,
) {
  return Effect.gen(function* () {
    const result: Request[] = [];
    if (actor.agentRank || !projects.length) return result;
    const org = actor.organisationId;
    const read = tx.backend === "postgres" ? postgresRows(tx.db) : sqliteRows(tx.db);
    const approvals =
      tx.backend === "postgres"
        ? decisionApprovalReadsPostgres(tx.db, actor)
        : decisionApprovalReadsSqlite(tx.db, actor);
    const candidates = yield* read<{
      id: string;
      shipId: string | null;
      priority: number | null;
    }>(sql`
      select d.id, coalesce(a.agent_ship_id, writer.agent_ship_id) as "shipId", i.priority
      from project_decisions d
      left join issues i on i.organisation_id=d.organisation_id and i.id=d.primary_issue_id
        and i.project_id=d.project_id and i.archived_at is null
      left join users a on a.organisation_id=d.organisation_id and a.id=i.assignee_id and a.agent_fleet_id=${fleet}
      left join users writer on writer.organisation_id=d.organisation_id and writer.id=d.recorded_by_id
        and writer.agent_fleet_id=${fleet}
      where d.organisation_id=${org} and d.project_id in (${ids(projects.map((p) => p.id))})
        and d.status='proposed' and (d.assignee_id=${actor.id} or (d.assignee_id is null and (d.human_response_required or d.choices is not null)))
      order by case when i.priority=1 then 0 else 1 end, d.created_at, d.id`);
    if (!candidates.length) return result;
    const decisionIds = candidates.map((c) => c.id);
    const data = yield* tx.backend === "postgres"
      ? rowData(tx.db, actor, decisionIds, undefined, policy)
      : rowDataSqlite(tx.db, actor, decisionIds, undefined, policy);
    const byId = new Map(data.map((row) => [row.decision.id, row] as const));
    for (const candidate of candidates) {
      const row = byId.get(candidate.id);
      if (
        !row ||
        !(yield* canAnswerDecisionWith(approvals, actor, policy, row.decision, row.project))
      )
        continue;
      const d = row.decision;
      result.push({
        id: d.id,
        kind: "decision",
        reference: d.identifier,
        title: d.title,
        urgent: candidate.priority === 1,
        createdAt: d.createdAt.toISOString(),
        shipId: candidate.shipId,
      });
    }
    return result;
  });
}

const phaseLabels: Readonly<Record<string, string>> = {
  blocked: "waiting on a dependency",
  started: "in progress",
  unstarted: "ready to start",
  completed: "complete",
  canceled: "cancelled",
  duplicate: "a duplicate",
  triage: "awaiting triage",
  backlog: "in the backlog",
};

export function describeWork(items: readonly Outcome[], previousPublication?: number) {
  const blocked = items.filter((item) => item.blocked);
  const active = items.filter((item) => item.phase === "started" && !item.blocked);
  const ready = items.filter((item) => item.phase === "unstarted" && !item.blocked);
  const completed = items.filter((item) => item.phase === "completed");
  const cancelled = items.filter((item) => item.phase === "canceled");
  const duplicates = items.filter((item) => item.phase === "duplicate");
  const waiting = items.filter(
    (item) => !item.blocked && (item.phase === "triage" || item.phase === "backlog"),
  );
  const closed = items.findLast(
    (item) => item.phase === "completed" || item.phase === "canceled" || item.phase === "duplicate",
  );
  const lead = blocked[0] ?? active[0] ?? ready[0] ?? waiting[0] ?? closed;
  const phase = !lead ? "idle" : lead.blocked ? "blocked" : lead.phase;
  const label = phaseLabels[phase];
  const reopened =
    previousPublication !== undefined &&
    lead?.lastClosure &&
    Number(lead.reopenedAt) > previousPublication &&
    phase !== "completed" &&
    phase !== "canceled" &&
    phase !== "duplicate";
  const headline =
    lead && label
      ? `${lead.reference} ${reopened ? "reopened and " : ""}is ${label}.`
      : "No active work to report.";
  const counts = [
    blocked.length && `${blocked.length} blocked`,
    active.length && `${active.length} in progress`,
    ready.length && `${ready.length} ready`,
    waiting.length && `${waiting.length} waiting`,
    completed.length && `${completed.length} complete`,
    duplicates.length && `${duplicates.length} duplicate${duplicates.length === 1 ? "" : "s"}`,
    cancelled.length && `${cancelled.length} cancelled`,
  ]
    .filter(Boolean)
    .join(" · ");
  const body = items.length > 1 ? counts : "";
  const nextStep =
    phase === "blocked"
      ? "Waiting for prerequisite work to finish."
      : ready.length && phase !== "unstarted"
        ? `Next up is ${ready[0]!.reference}.`
        : "";
  return {
    phase,
    headline,
    body,
    nextStep,
    fingerprint: digest(
      items.map((i) => [i.id, i.shipId, i.reference, i.phase, i.blocked, i.lastClosure]),
    ),
  };
}

export function channelStatusSources(tx: SourceTx, member: Member, fleet: string) {
  return Effect.gen(function* () {
    const auth =
      tx.backend === "postgres"
        ? postgresInitiativeAuthorisation(tx.db)
        : sqliteInitiativeAuthorisation(tx.db);
    const actor = yield* auth.currentActor(member);
    const policy = yield* auth.load(actor);
    const { visible, shared } = yield* audience(tx, actor, policy, fleet);
    // Moves store the old reference atomically. Retire the entire old projection,
    // including its counts, even when the shared project IDs have not changed.
    const read = tx.backend === "postgres" ? postgresRows(tx.db) : sqliteRows(tx.db);
    const transfers = shared.length
      ? yield* read<{ identifier: string }>(sql`
      select a.identifier from issue_identifier_aliases a join projects p
        on p.organisation_id = a.organisation_id
        and substr(a.identifier, 1, length(p.key) + 1) = p.key || '-'
      where a.organisation_id = ${actor.organisationId} and p.id in (${ids(shared.map((p) => p.id))})
      order by a.identifier`)
      : [];
    const audienceVersion = digest([
      policy.mode,
      shared.map((p) => p.id),
      transfers.map((a) => a.identifier),
    ]);
    const outcomes = shared.length ? yield* work(tx, actor.organisationId, fleet, shared) : [];
    const personal = yield* requests(tx, actor, policy, visible, fleet);
    return {
      forShip(shipId: string | null, previousPublication?: number) {
        const inChannel = (item: { shipId: string | null }) =>
          shipId === null || item.shipId === shipId;
        return {
          ...describeWork(outcomes.filter(inChannel), previousPublication),
          ...(!shared.length && policy.mode === "scoped"
            ? {
                headline: "No shared briefing is available.",
                nextStep: "Open your projects for details.",
                phase: "unavailable",
              }
            : {}),
          audienceVersion,
          actions: personal
            .filter(inChannel)
            .map(({ id, reference, title, createdAt, urgent, kind }) => ({
              id,
              reference,
              title,
              createdAt,
              urgent,
              kind,
            })),
        };
      },
    };
  });
}
