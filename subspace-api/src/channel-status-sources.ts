import { createHash } from "node:crypto";
import { or, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "./db";
import { approvalTarget } from "./decision-choices";
import type { SqliteDatabase } from "./db/sqlite";
import { isAdministrator, type Member } from "./identity";
import { directFleetIds, initiativeLineage } from "./initiative-access";
import { problem } from "./problems";
import { atCutoff, changesAfter, observeWork, type Cutoff } from "./stores/briefing-cutoff";
import type { SavedAsk } from "./stores/channel-maintenance";
import { effectiveFleetRole, readAuthority } from "./stores/fleet-access";
import { postgresRows, sqliteRows } from "./stores/fleet-reads/queries";
import { postgresInitiativeAuthorisation } from "./stores/initiative-access/postgres";
import { sqliteInitiativeAuthorisation } from "./stores/initiative-access/sqlite";
import { visibleProject, type InitiativePolicy } from "./stores/initiative-access/policy";
import { decisionApprovalReadsPostgres } from "./stores/decision-access/postgres";
import { decisionApprovalReadsSqlite } from "./stores/decision-access/sqlite";
import { canAnswerDecisionWith, type ApprovalReads } from "./stores/decision-access/policy";
import { rowData } from "./stores/decision-reads/postgres";
import { rowDataSqlite } from "./stores/decision-reads/sqlite";

export type SourceTx =
  | { backend: "postgres"; db: (typeof Database)["Service"] }
  | { backend: "sqlite"; db: Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0] };

export const digest = (data: unknown) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");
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
  projectId: string;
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
function projectReaders(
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
  return readers;
}

export function sharedProjects(
  projects: Project[],
  routes: Map<string, string[]>,
  grants: readonly Grant[],
) {
  return common(projects, projectReaders(projects, routes, grants));
}

function common(projects: readonly Project[], readers: Map<string, Set<string>>) {
  return projects.filter((p) => [...readers.values()].every((access) => access.has(p.id)));
}

// Officer actions have no recipient sign-in. Count administrators whose
// stored roles agree, using the same audience for publication and delivery.
export const channelAdmin = sql`(u.role='admin' and coalesce(u.token_role,'admin')='admin')`;
export const channelRecipient = sql`(f.all_members_observer or g.role is not null or ${channelAdmin})`;

function canReadChannelProjects(
  actor: Member,
  policy: InitiativePolicy,
  fleet: string,
  routes: ReadonlyMap<string, string[]>,
  projects: readonly Project[],
) {
  return (
    policy.mode !== "scoped" ||
    projects.length > 0 ||
    [...routes.keys()].some((id) => policy.grants.has(id)) ||
    (actor.agentRank && actor.agentFleetId === fleet) ||
    isAdministrator(actor)
  );
}

function audience(tx: SourceTx, actor: Member, policy: InitiativePolicy, fleet: string) {
  return Effect.gen(function* () {
    const org = actor.organisationId;
    const read = tx.backend === "postgres" ? postgresRows(tx.db) : sqliteRows(tx.db);
    const allowed = actor.agentRank
      ? actor.agentFleetId === fleet
      : yield* readAuthority(read, fleet, { user: actor.id }).pipe(
          Effect.map((access) => access && effectiveFleetRole(actor, access)),
        );
    if (!allowed) return yield* Effect.fail(problem(404, "Channel unavailable."));
    const routes = routedInitiatives(policy, fleet);
    const projects = routes.size
      ? yield* read<Project>(sql`
      select id, initiative_id as "initiativeId" from projects
      where organisation_id = ${org} and archived_at is null
        and initiative_id in (${ids([...routes.keys()])}) order by id`)
      : [];
    const visible = projects.filter((p) => visibleProject(policy, p));
    if (!canReadChannelProjects(actor, policy, fleet, routes, visible))
      return yield* Effect.fail(problem(404, "Channel unavailable."));
    if (policy.mode !== "scoped" || !projects.length)
      return {
        visible,
        shared: visible,
        complete: visible.length === projects.length,
        readers: policy.mode === "scoped" ? new Map<string, Set<string>>() : null,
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
    const readers = projectReaders([...projects], routes, grants);
    const shared = common(projects, readers).filter((p) => visibleProject(policy, p));
    return {
      visible,
      shared,
      complete: shared.length === projects.length,
      readers,
    };
  });
}

function work(
  tx: SourceTx,
  org: string,
  fleet: string,
  projects: readonly Project[],
  ships?: string[],
) {
  const read = tx.backend === "postgres" ? postgresRows(tx.db) : sqliteRows(tx.db);
  const scope = ids(projects.map((p) => p.id));
  const sortAt = sql`coalesce(i.completed_at, i.canceled_at, i.created_at)`;
  return read<Outcome & { projectId: string; version: number; sortAt: number | string }>(sql`
    select ${tx.backend === "postgres" ? sql`extract(epoch from ${sortAt}) * 1000` : sortAt} as "sortAt",
      i.project_id as "projectId", i.id, i.version, i.identifier as reference, u.agent_ship_id as "shipId", w.type as phase,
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
       join workflow_states destination on destination.organisation_id = event.organisation_id
         and destination.project_id = i.project_id and cast(destination.id as text) = (event.data ->> 'stateId')
       where event.organisation_id = i.organisation_id and event.issue_id = i.id
         and event.kind = 'issue.changed' and closed.type in ('completed','canceled','duplicate')
         and destination.type not in ('completed','canceled','duplicate')
       order by event.created_at desc, event.id desc limit 1)
    where i.organisation_id=${org} and i.archived_at is null and i.type='issue'
      and i.project_id in (${scope}) and u.agent_fleet_id=${fleet}
      ${ships ? sql`and u.agent_ship_id in (${ids(ships)})` : sql``}
    order by "sortAt", i.id`);
}

// Keep signed evidence independent of PR ingestion order. Only an active
// link through a current project mapping can expose it to this channel.
function pullSources(tx: SourceTx, org: string, projects: Project[], scope: SQL) {
  const read = tx.backend === "postgres" ? postgresRows(tx.db) : sqliteRows(tx.db);
  return read<{
    shipId: string | null;
    issue: string;
    issueId: string;
    reference: string;
    id: string;
    state: string;
    head: string | null;
    updatedAt: string;
    failure: string | null;
    approvalExpired: number;
    login: string | null;
    verdict: string | null;
  }>(sql`
  select u.agent_ship_id as "shipId", i.identifier as issue, i.id as "issueId", p.repository || '#' || p.number as reference,
    p.id,p.state,p.head_sha as head,p.github_updated_at as "updatedAt",r.login,r.verdict,f.failure,
    case when r.verdict='approved' and r.observed_at<=${Date.now() - 180_000} then 1 else 0 end as "approvalExpired"
  from issues i left join users u on u.organisation_id=i.organisation_id and u.id=i.assignee_id
  join issue_pull_request_links l on l.organisation_id=i.organisation_id and l.issue_id=i.id and l.active
  join github_pull_requests p on p.organisation_id=i.organisation_id and p.id=l.pull_request_id
  join project_repositories m on m.organisation_id=i.organisation_id and m.project_id=i.project_id and m.repository=p.repository
  left join github_poll_failures f on f.organisation_id=p.organisation_id and f.repository=p.repository
  left join github_pull_reviews r on r.organisation_id=p.organisation_id and r.repository=p.repository and r.number=p.number and r.head_sha=p.head_sha
  where i.organisation_id=${org} and i.archived_at is null and i.type='issue' and ${scope}
    and i.project_id in (${ids(projects.map((p) => p.id))})
    and (f.failure is null or f.failure<>'denied')
  order by i.identifier,p.id,r.login`);
}

// Resolve approval eligibility through the same rules as the decision detail.
// Only typed references from the visible project set can enter the personal list.
function requests(
  tx: SourceTx,
  actor: Member,
  policy: InitiativePolicy,
  projects: Project[],
  fleet: string | null,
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
    const targets = data.flatMap(({ decision, project }) => {
      const approval = approvalTarget(decision.choices);
      return approval ? [{ decisionId: decision.id, projectId: project.id, approval }] : [];
    });
    // Decision detail uses unrestricted action policy in organisation mode.
    const actionPolicy = policy.mode === "scoped" ? policy : null;
    const answers = yield* approvals.answerTargets(actionPolicy, targets);
    const byId = new Map(data.map((row) => [row.decision.id, row] as const));
    for (const candidate of candidates) {
      const row = byId.get(candidate.id);
      if (!row) continue;
      const answer = answers.get(candidate.id);
      const reads: ApprovalReads = answer
        ? {
            ...approvals,
            canReadTarget: () => Effect.succeed(answer.readable),
            currentDocument: () => Effect.succeed(answer.document),
          }
        : approvals;
      if (!(yield* canAnswerDecisionWith(reads, actor, actionPolicy, row.decision, row.project)))
        continue;
      const d = row.decision;
      result.push({
        id: d.id,
        projectId: row.project.id,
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

function requestBindings(tx: SourceTx, org: string, projects: Project[], savedIds: string[]) {
  if (!savedIds.length || !projects.length) return Effect.succeed([]);
  const read = tx.backend === "postgres" ? postgresRows(tx.db) : sqliteRows(tx.db);
  return read<{ id: string; projectId: string; reference: string }>(sql`
    select id, project_id as "projectId", identifier as reference from issues
    where organisation_id=${org} and archived_at is null and id in (${ids(savedIds)})
      and project_id in (${ids(projects.map((p) => p.id))})`);
}

function requestLinks(
  tx: SourceTx,
  org: string,
  projects: Project[],
  saved: readonly { ask: SavedAsk; projects?: ReadonlySet<string> }[],
  assigned?: SQL,
) {
  return Effect.gen(function* () {
    const issueIds = new Set(saved.flatMap(({ ask }) => (ask.issueId ? [ask.issueId] : [])));
    const bindings = yield* requestBindings(tx, org, projects, [...issueIds]);
    const bound = new Map(bindings.map((binding) => [binding.id, binding]));
    const pullIds = new Set<string>();
    for (const { ask, projects: scope } of saved) {
      if (!ask.issueId || (ask.kind !== "merge" && ask.kind !== "review")) continue;
      const binding = bound.get(ask.issueId);
      if (binding && binding.reference === ask.issue && (!scope || scope.has(binding.projectId)))
        pullIds.add(binding.id);
    }
    const scope = or(assigned, pullIds.size ? sql`i.id in (${ids([...pullIds])})` : undefined);
    const linked = projects.length && scope ? yield* pullSources(tx, org, projects, scope) : [];
    return { bindings, linked };
  });
}

/** Load only what the fleet badge shares with the page's actions. */
export function channelRequestSources(
  tx: SourceTx,
  member: Member,
  fleets: string[],
  saved: readonly { fleet: string; ask: SavedAsk }[],
) {
  return Effect.gen(function* () {
    const auth =
      tx.backend === "postgres"
        ? postgresInitiativeAuthorisation(tx.db)
        : sqliteInitiativeAuthorisation(tx.db);
    const actor = yield* auth.currentActor(member);
    const policy = yield* auth.load(actor);
    const routes = fleets.map((fleet) => ({ fleet, routes: routedInitiatives(policy, fleet) }));
    const initiatives = [...new Set(routes.flatMap((route) => [...route.routes.keys()]))];
    const read = tx.backend === "postgres" ? postgresRows(tx.db) : sqliteRows(tx.db);
    const projects = initiatives.length
      ? yield* read<Project>(sql`select id,initiative_id as "initiativeId" from projects
        where organisation_id=${actor.organisationId} and archived_at is null and initiative_id in (${ids(initiatives)})`)
      : [];
    const visible = projects.filter((project) => visibleProject(policy, project));
    const fleetProjects = new Map<string, Set<string>>();
    for (const { fleet, routes: scope } of routes) {
      const inFleet = visible.filter((project) => scope.has(project.initiativeId));
      if (canReadChannelProjects(actor, policy, fleet, scope, inFleet))
        fleetProjects.set(fleet, new Set(inFleet.map((project) => project.id)));
    }
    const decisions = yield* requests(tx, actor, policy, visible, null);
    const scoped = saved.flatMap(({ fleet, ask }) => {
      const projects = fleetProjects.get(fleet);
      return projects ? [{ ask, projects }] : [];
    });
    const { bindings, linked } = yield* requestLinks(tx, actor.organisationId, visible, scoped);
    return { fleetProjects, decisions, bindings, linked };
  });
}

export const requestOwner = (fleet: string, id: string, rank?: string, ship?: string | null) =>
  digest([fleet, id, rank, ship]);

export function channelStatusSources(
  tx: SourceTx,
  member: Member,
  fleet: string,
  saved: readonly SavedAsk[] = [],
  workShips?: string[],
) {
  return Effect.gen(function* () {
    const auth =
      tx.backend === "postgres"
        ? postgresInitiativeAuthorisation(tx.db)
        : sqliteInitiativeAuthorisation(tx.db);
    const actor = yield* auth.currentActor(member);
    const policy = yield* auth.load(actor);
    const { visible, shared, complete, readers } = yield* audience(tx, actor, policy, fleet);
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
    // A withdrawn repository mapping must also retire any prose based on its pull requests.
    const repositories = shared.length
      ? yield* read<{ project: string; repository: string }>(
          sql`select project_id as project,repository from project_repositories where organisation_id=${actor.organisationId} and project_id in (${ids(shared.map((p) => p.id))}) order by project_id, repository`,
        )
      : [];
    const people = yield* read<{ id: string }>(sql`select u.id from users u
     left join fleet_access f on f.fleet_id=${fleet}
     left join fleet_access_grants g on g.fleet_id=${fleet} and g.user_id=u.id and g.organisation_id=u.organisation_id
     where u.organisation_id=${actor.organisationId} and u.active and u.agent_rank is null
       and ${channelRecipient} order by u.id`);
    const assignments = yield* read<{
      id: string;
      shipId: string | null;
      rank: string;
      generation: number;
    }>(sql`select id,agent_ship_id as "shipId",agent_rank as rank,coalesce(g.generation,0) as generation from users u left join channel_assignments g on g.user_id=u.id
      where organisation_id=${actor.organisationId} and agent_fleet_id=${fleet} and active and agent_rank in ('rearAdmiral','captain') order by id`);
    const assignment = (id: string) => digest([fleet, assignments.find((a) => a.id === id)]);
    const audienceVersion = digest([
      "officer-briefing-v1",
      people.map((p) => p.id),
      ...(repositories.length ? [repositories.map((r) => [r.project, r.repository])] : []),
      policy.mode,
      ...(complete ? [] : ["partial"]),
      shared.map((p) => p.id),
      transfers.map((a) => a.identifier),
    ]);
    const observe = workShips?.length !== 0;
    const outcomes =
      observe && shared.length
        ? yield* work(tx, actor.organisationId, fleet, shared, workShips)
        : [];
    const timed = outcomes.map(({ sortAt, ...item }) => ({
      ...item,
      lastClosure: item.lastClosure ?? null,
      reopenedAt: item.reopenedAt ?? null,
      sortAt: Number(sortAt),
      key: digest([item.id, item.shipId, item.reference]),
    }));
    const visibleWork =
      !observe || visible.length === shared.length
        ? outcomes
        : yield* work(tx, actor.organisationId, fleet, visible, workShips);
    // Keep scheduling metadata out of live officer write tokens.
    const authorised = visibleWork.map(({ sortAt: _sortAt, ...row }) => row);
    const assigned = observe
      ? sql`u.agent_fleet_id=${fleet} ${workShips ? sql`and u.agent_ship_id in (${ids(workShips)})` : sql``}`
      : undefined;
    const { bindings, linked } = yield* requestLinks(
      tx,
      actor.organisationId,
      visible,
      saved.map((ask) => ({ ask })),
      assigned,
    );
    const decisionShip = sql`coalesce(u.agent_ship_id,w.agent_ship_id)`;
    const decisions =
      observe && visible.length
        ? yield* read<{
            id: string;
            shipId: string | null;
            projectId: string;
            identifier: string;
            version: number;
            status: string;
            superseded: string | null;
          }>(sql`
     select d.id,d.project_id as "projectId",d.identifier,d.version,d.status,d.superseded_by_id as superseded,${decisionShip} as "shipId"
     from project_decisions d left join issues i on i.organisation_id=d.organisation_id and i.id=d.primary_issue_id and i.archived_at is null
     left join users u on u.organisation_id=d.organisation_id and u.id=i.assignee_id and u.agent_fleet_id=${fleet}
     left join users w on w.organisation_id=d.organisation_id and w.id=d.recorded_by_id and w.agent_fleet_id=${fleet}
     where d.organisation_id=${actor.organisationId} and d.project_id in (${ids(visible.map((p) => p.id))})
       ${workShips ? sql`and ${decisionShip} in (${ids(workShips)})` : sql``} order by d.id`)
        : [];
    const personal = yield* requests(tx, actor, policy, visible, fleet);
    return {
      complete,
      readers,
      // Personal actions can target the recipient's own issues. Use the same
      // fleet and officer visibility as the channel, only on demand.
      personalTargets(references: string[]) {
        if (!references.length || !visible.length) return Effect.succeed([]);
        return read<{ id: string; projectId: string; reference: string; assigneeId: string }>(sql`
          select id, project_id as "projectId", identifier as reference, assignee_id as "assigneeId"
          from issues where organisation_id=${actor.organisationId} and archived_at is null and type='issue'
            and project_id in (${ids(visible.map((p) => p.id))}) and identifier in (${ids(references)})
            and assignee_id is not null`);
      },
      // Authority generations fence stale drafts. Request ownership survives
      // reactivation only for the original officer in the same assignment.
      requestOwner(id: string) {
        const owner = assignments.find((a) => a.id === id);
        return requestOwner(fleet, id, owner?.rank, owner?.shipId);
      },
      bindings,
      linked,
      writeAudience: digest([
        assignment(actor.id),
        actor.id,
        fleet,
        audienceVersion,
        actor.agentShipId,
        ...(readers ? [...readers].map(([id, set]) => [id, [...set].sort()]).sort() : []),
      ]),
      audienceVersion,
      changesAfter: (tick: number) =>
        changesAfter(
          tx,
          actor.organisationId,
          shared.map((p) => p.id),
          tick,
        ),
      forShip(shipId: string | null, previousPublication?: number, cutoff?: Cutoff) {
        const inChannel = (item: { shipId: string | null }) =>
          shipId === null || item.shipId === shipId;
        const currentDecisions = decisions.filter(inChannel);
        const current = timed.filter(inChannel);
        const sharedItems = cutoff ? atCutoff(current, cutoff) : current;
        const historyUnavailable = current.length > 0 && !sharedItems.length;
        const unavailable = historyUnavailable || (!shared.length && policy.mode === "scoped");
        const work = authorised.filter(inChannel);
        const assigned = new Set(work.map((i) => i.reference));
        const pulls = linked.filter((p) => inChannel(p) && assigned.has(p.issue));
        const sharedReferences = new Set(sharedItems.map((i) => i.reference));
        const sharedPulls = pulls.filter((p) => sharedReferences.has(p.issue));
        const description = describeWork(sharedItems, previousPublication);
        const versioned = new Map(
          currentDecisions
            .filter((d) => shared.some((p) => p.id === d.projectId))
            .map((d) => [d.identifier, digest(d)]),
        );
        for (const pull of sharedPulls)
          versioned.set(pullBinding(pull), digest([pull.state, pull.head]));
        const outcomeItems = sharedItems.map(({ key, reference, phase, lastClosure }) => ({
          key,
          reference,
          phase,
          lastClosure,
        }));
        const trackerDependencies = outcomeItems.map((item) => item.key);
        const sharedDependencies = [
          ...assignments.filter(inChannel).map((a) => assignment(a.id)),
          ...currentDecisions
            .filter((d) => shared.some((p) => p.id === d.projectId))
            .map((d) => digest([d.id, d.identifier])),
          ...trackerDependencies,
        ];
        const pullDependencies = sharedPulls.map((p) => ({
          issue: p.issue,
          // Also recognise the link stamps stored by previous versions.
          stamp: digest([p.id, p.issue, p.reference]),
        }));
        const dependencies = new Set([
          ...sharedDependencies,
          ...pullDependencies.map((p) => p.stamp),
        ]);
        return {
          ...description,
          work,
          pulls,
          dependencies,
          trackerDependencies,
          outcomeItems,
          observations: () => observeWork(sharedItems),
          authoredDependencies: (issueReferences: readonly string[]) => [
            ...sharedDependencies,
            ...pullDependencies
              .filter((p) => issueReferences.includes(p.issue))
              .map((p) => p.stamp),
          ],
          versioned,
          sourceVersion: digest([work, pulls, currentDecisions]),
          decisions: currentDecisions,
          ...(unavailable
            ? {
                headline: "No shared briefing is available.",
                ...(historyUnavailable ? { fingerprint: digest(["unavailable"]) } : {}),
                nextStep: "Open your projects for details.",
                phase: "unavailable",
              }
            : {}),
          audienceVersion,
          actions: personal
            .filter(inChannel)
            .map(({ id, reference, title, createdAt, urgent, kind, shipId: origin }) => ({
              shipId: origin,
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

export const pullBinding = (p: { id: string; issueId: string; reference: string }) =>
  digest(["pull", p.id, p.issueId, p.reference]);
