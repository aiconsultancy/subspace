import { sql } from "drizzle-orm";
import { sqliteComparisonGlob, sqliteComparisonKey } from "../../db/sqlite-lowercase";
import { issueEvidence as sqliteEvidence } from "../../db/sqlite-schema";
import { cursorTime, type CursorPosition } from "../../paging";
import type { ProjectEvidence, ProjectEvidenceQuery } from "../../project-evidence-model";
import { issueEvidence as postgresEvidence } from "../../schema";
import type { InitiativePolicy } from "../initiative-access/policy";
import { readableProjectIds } from "../initiative-access/postgres";
import { readableProjectIdsSqlite } from "../initiative-access/sqlite";
import { liveEvidenceForIssue } from "./query";

export type ProjectEvidenceFilters = Required<
  Pick<typeof ProjectEvidenceQuery.Type, "groupBy" | "state" | "addedBy">
> & {
  q: string;
};
type GroupOrder = [position: number, label: string, key: string];
export type ProjectEvidencePosition = { group: GroupOrder; entry: CursorPosition };
type Result = typeof ProjectEvidence.Type;
type Group = Result["groups"][number];
type Item = Result["items"][number];

/** When the item or group key is null, its side of the left join has no row. */
export type ProjectEvidenceRow = Result["summary"] & {
  groupKey: Group["key"] | null;
  groupPosition: number;
  groupLabel: string;
  groupTitle: string | null;
  groupIssuesWithEvidence: number;
  groupIssuesTotal: number;
  id: Item["id"] | null;
  identifier: Item["identifier"];
  title: Item["title"];
  type: Item["type"];
  stateId: Item["state"]["id"];
  stateName: Item["state"]["name"];
  stateType: Item["state"]["type"];
  parentId: string | null;
  parentIdentifier: string;
  parentTitle: string;
  milestoneId: string | null;
  milestoneName: string;
  evidenceCount: number;
  /** The newest matching live entry's time, as a cursor time. */
  latest: string;
  previewIds: string;
  hasMore: number | null;
};

/** SQLite returns the newest matching entry's time as epoch milliseconds. */
export type ProjectEvidenceSqliteRow = Omit<ProjectEvidenceRow, "latest"> & { latest: number };

export const unassignedGroupPosition = 2147483647;

const groupDimensions = {
  tracker: {
    key: sql`case when p.type = 'tracker' then cast(p.id as text) end`,
    // Trackers follow their issue number, so EVC-9 comes before EVC-10; `none` comes last.
    position: sql`case when p.type = 'tracker' then p.number else ${unassignedGroupPosition} end`,
    label: sql`case when p.type = 'tracker' then p.identifier else '' end`,
    title: sql`case when p.type = 'tracker' then p.title end`,
  },
  milestone: {
    key: sql`cast(m.id as text)`,
    position: sql`coalesce(m.sort_order, ${unassignedGroupPosition})`,
    label: sql`''`,
    title: sql`m.name`,
  },
  none: { key: sql`'all'`, position: sql`0`, label: sql`''`, title: sql`null` },
};

function entrySearch(backend: "postgres" | "sqlite", q: string) {
  if (!q) return sql`true`;
  if (backend === "postgres") {
    const needle = sql`lower(${q})`;
    return sql`(strpos(lower(i.identifier), ${needle}) > 0 or strpos(lower(i.title), ${needle}) > 0
      or strpos(lower(e.title), ${needle}) > 0 or strpos(lower(e.note), ${needle}) > 0)`;
  }
  const needle = sqliteComparisonKey(q);
  const pattern = sqliteComparisonGlob(needle);
  return sql`(instr(lower(i.identifier), ${needle}) > 0 or instr(i.title_key, ${needle}) > 0
    or e.title glob ${pattern} or e.note glob ${pattern})`;
}

function pageAfter(backend: "postgres" | "sqlite", after?: ProjectEvidencePosition) {
  if (!after) return sql``;
  const [position, label, key] = after.group;
  const time =
    backend === "postgres" ? sql`cast(${after.entry.time} as timestamptz)` : after.entry.timeMs;
  const group = sql`(i.group_position, i.group_label, i.group_key)`;
  const anchor = sql`(${position}, ${label}, ${key})`;
  return sql`and (${group} > ${anchor} or (${group} = ${anchor} and (
    c.latest < ${time} or (c.latest = ${time} and i.id > ${after.entry.id}))))`;
}

/** One result carries the summary, every matching group and the page with its preview IDs. */
export function projectEvidencePage(
  backend: "postgres" | "sqlite",
  organisationId: string,
  projectId: string,
  policy: InitiativePolicy | null,
  filters: ProjectEvidenceFilters,
  limit: number,
  after?: ProjectEvidencePosition,
) {
  const dimension = groupDimensions[filters.groupBy];
  const projectIds = backend === "postgres" ? readableProjectIds : readableProjectIdsSqlite;
  const parentVisibility = policy
    ? sql`and p.project_id in ${projectIds({ organisationId }, policy)}`
    : sql``;
  const collation = backend === "postgres" ? sql`"C"` : sql`binary`;
  const titleKey = backend === "sqlite" ? sql`, i.title_key` : sql``;
  const authorJoin =
    filters.addedBy === "anyone"
      ? sql``
      : sql`join users u on u.organisation_id = e.organisation_id and u.id = e.created_by_id
          and ${filters.addedBy === "agents" ? sql`u.agent_rank is not null` : sql`u.agent_rank is null`}`;
  const stateFilter =
    filters.state === "all"
      ? sql`true`
      : filters.state === "completed"
        ? sql`i.state_type = 'completed'`
        : sql`i.state_type not in ('completed', 'canceled', 'duplicate')`;
  const liveEvidence = liveEvidenceForIssue(
    backend === "postgres" ? postgresEvidence : sqliteEvidence,
    organisationId,
    sql`i.id`,
  );
  const previewIds =
    backend === "postgres" ? sql`cast(json_agg(id) as text)` : sql`json_group_array(id)`;
  const latest = backend === "postgres" ? cursorTime(sql`p.latest`) : sql`p.latest`;
  const ungrouped = filters.groupBy === "none";
  // SQLite keeps the project issues on the outer side of CROSS JOIN, so the entry lookup
  // uses both the organisation and issue columns of the index.
  return sql`
    with project_issues as materialized (
      select i.id, i.identifier, i.title, i.type${titleKey},
        s.id as state_id, s.name as state_name, s.type as state_type,
        p.id as parent_id, p.identifier as parent_identifier, p.title as parent_title,
        m.id as milestone_id, m.name as milestone_name,
        coalesce(${dimension.key}, 'none') collate ${collation} as group_key,
        ${dimension.position} as group_position,
        ${dimension.label} collate ${collation} as group_label,
        ${dimension.title} as group_title
      from issues i
      join workflow_states s
        on s.organisation_id = i.organisation_id and s.project_id = i.project_id and s.id = i.state_id
      left join issues p
        on p.organisation_id = i.organisation_id and p.id = i.parent_id
          and p.archived_at is null ${parentVisibility}
      left join project_milestones m
        on m.organisation_id = i.organisation_id and m.project_id = i.project_id and m.id = i.milestone_id
      where i.organisation_id = ${organisationId} and i.project_id = ${projectId}
        and i.archived_at is null
    ), matching_entries as materialized (
      select e.id, e.issue_id, e.created_at
      from project_issues i
      cross join issue_evidence e
      ${authorJoin}
      where e.organisation_id = ${organisationId} and e.issue_id = i.id and e.removed_at is null
        and ${stateFilter} and ${entrySearch(backend, filters.q)}
    ), entry_counts as (
      select issue_id, max(created_at) as latest, count(*) as evidence_count
      from matching_entries
      group by issue_id
    ), totals as (
      select i.group_key, i.group_position, i.group_label, i.group_title,
        count(*) as issues_total,
        count(c.issue_id) as issues_with_evidence,
        sum(c.evidence_count) as entries,
        count(*) filter (
          where i.type <> 'tracker' and i.state_type = 'completed' and ${stateFilter}
            and not exists ${liveEvidence}
        ) as completed_without_evidence
      from project_issues i
      left join entry_counts c on c.issue_id = i.id
      group by i.group_key, i.group_position, i.group_label, i.group_title
    ), summary as (
      select cast(coalesce(sum(issues_with_evidence), 0) as integer) as issues_with_evidence,
        cast(coalesce(sum(entries), 0) as integer) as entries,
        cast(coalesce(sum(completed_without_evidence), 0) as integer) as completed_without_evidence
      from totals
    ), page_candidates as (
      select i.*, c.latest, c.evidence_count
      from project_issues i join entry_counts c on c.issue_id = i.id
      where true ${pageAfter(backend, after)}
      order by i.group_position, i.group_label, i.group_key, c.latest desc, i.id
      limit ${limit + 1}
    ), issue_page as (
      select page_candidates.*, cast(count(*) over () > ${limit} as integer) as has_more
      from page_candidates
      order by group_position, group_label, group_key, latest desc, id
      limit ${limit}
    ), previews as (
      select issue_id, ${previewIds} as ids
      from (
        select e.id, e.issue_id, row_number() over (
          partition by e.issue_id order by e.created_at desc, e.id desc
        ) as entry_rank
        from matching_entries e join issue_page p on p.id = e.issue_id
      ) ranked
      where entry_rank <= 6
      group by issue_id
    )
    select s.issues_with_evidence as "issuesWithEvidence", s.entries,
      s.completed_without_evidence as "completedWithoutEvidence",
      ${ungrouped ? sql`'all'` : sql`g.group_key`} as "groupKey",
      g.group_position as "groupPosition", g.group_label as "groupLabel", g.group_title as "groupTitle",
      cast(coalesce(g.issues_total, 0) as integer) as "groupIssuesTotal",
      cast(coalesce(g.issues_with_evidence, 0) as integer) as "groupIssuesWithEvidence",
      p.id, p.identifier, p.title, p.type, p.state_id as "stateId", p.state_name as "stateName",
      p.state_type as "stateType", p.parent_id as "parentId", p.parent_identifier as "parentIdentifier",
      p.parent_title as "parentTitle", p.milestone_id as "milestoneId",
      p.milestone_name as "milestoneName", cast(p.evidence_count as integer) as "evidenceCount",
      ${latest} as latest, p.has_more as "hasMore", coalesce(v.ids, '[]') as "previewIds"
    from summary s
    left join totals g on ${ungrouped ? sql`true` : sql`g.issues_with_evidence > 0`}
    left join issue_page p on p.group_key = g.group_key
    left join previews v on v.issue_id = p.id
    order by g.group_position, g.group_label, g.group_key, p.latest desc, p.id
  `;
}
