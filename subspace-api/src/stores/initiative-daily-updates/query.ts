import { and, eq, gte, inArray, lt, lte, sql } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import type { ListQuery } from "./contract";
import { approvalDecision } from "../decision-access/query";
import { evidenceLimit } from "./policy";

type Tables = Pick<
  typeof postgres | typeof sqlite,
  "initiativeDailyUpdates" | "initiatives" | "users"
>;

export function dailyQueries({ initiativeDailyUpdates: updates, initiatives, users }: Tables) {
  const scope = (org: string, id: string) =>
    and(eq(updates.organisationId, org), eq(updates.initiativeId, id));
  return {
    previous: (org: string, id: string, date: string) =>
      and(scope(org, id), eq(updates.reportDate, date)),
    list: (org: string, id: string, query: ListQuery) =>
      and(
        scope(org, id),
        query.from ? gte(updates.reportDate, query.from) : undefined,
        query.through ? lte(updates.reportDate, query.through) : undefined,
        query.before ? lt(updates.reportDate, query.before) : undefined,
      ),
    names: (org: string, ids: readonly string[]) =>
      and(eq(initiatives.organisationId, org), inArray(initiatives.id, ids)),
    registered: (org: string, id: string, fleet: string) =>
      and(
        eq(users.organisationId, org),
        eq(users.id, id),
        eq(users.active, true),
        eq(users.agentRank, "rearAdmiral"),
        eq(users.agentFleetId, fleet),
      ),
  };
}

/**
 * Bounded, read-only evidence queries, shared by both dialects. JSON ->> and window functions are
 * supported by the pinned engines. Only the parameter/boolean encoding differs; timestamps in
 * SQLite are epoch milliseconds. Each query is run within the caller's transaction/snapshot.
 */
export function evidenceQueries(
  org: string,
  id: string,
  from: string | number,
  through: string | number,
  active: boolean | number,
) {
  const projectIds = sql`select id from projects
    where organisation_id = ${org} and initiative_id = ${id} and archived_at is null`;
  return {
    issues: sql`select i.identifier as reference, i.title, s.name as state,
      r.occurred_at as "occurredAt" from issues i
      join workflow_states s on s.id = i.state_id and s.organisation_id = ${org}
      join (select issue_id, max(created_at) as occurred_at from issue_activity
        where organisation_id = ${org} and created_at >= ${from} and created_at < ${through}
        group by issue_id) r on r.issue_id = i.id
      where i.organisation_id = ${org} and i.project_id in (${projectIds})
        and i.archived_at is null
      order by r.occurred_at desc, i.id limit ${evidenceLimit}`,
    decisions: sql`select d.identifier as reference, r.snapshot->>'title' as title,
      r.snapshot->>'status' as state, r.saved_at as "occurredAt"
      from project_decisions d join project_decision_revisions r
        on r.decision_id = d.id and r.organisation_id = ${org}
      where d.organisation_id = ${org} and d.project_id in (${projectIds})
        and not ${approvalDecision(sql.raw("d.choices"))}
        and r.saved_at >= ${from} and r.saved_at < ${through}
        and not exists (select 1 from project_decision_revisions later
          where later.organisation_id = ${org} and later.decision_id = d.id
            and later.number > r.number and later.saved_at < ${through})
      order by r.saved_at desc, d.id limit ${evidenceLimit}`,
    pullRequests: sql`select p.repository, p.number, a.title, a.state,
      a.observed_at as "occurredAt" from github_pull_requests p
      join github_pull_request_activity a on a.pull_request_id = p.id
        and a.organisation_id = ${org}
      where p.organisation_id = ${org} and a.observed_at >= ${from}
        and a.observed_at < ${through}
        and not exists (select 1 from github_pull_request_activity later
          where later.organisation_id = ${org} and later.pull_request_id = p.id
            and later.observed_at < ${through}
            and (later.observed_at > a.observed_at
              or (later.observed_at = a.observed_at and later.changed_at > a.changed_at)))
        and (
          (p.repository in (select repository from project_repositories
            where organisation_id = ${org} and project_id in (${projectIds}))
            and p.repository not in (
              select pr.repository from project_repositories pr join projects other
                on other.id = pr.project_id and other.organisation_id = ${org}
              where pr.organisation_id = ${org} and other.archived_at is null
                and other.initiative_id <> ${id}))
          or p.id in (select l.pull_request_id from issue_pull_request_links l
            join issues i on i.id = l.issue_id and i.organisation_id = ${org}
            join project_repositories pr on pr.project_id = i.project_id
              and pr.organisation_id = ${org} and pr.repository = p.repository
            where l.organisation_id = ${org} and l.active = ${active}
              and i.archived_at is null and i.project_id in (${projectIds})))
      order by a.observed_at desc, p.id limit ${evidenceLimit}`,
  };
}
