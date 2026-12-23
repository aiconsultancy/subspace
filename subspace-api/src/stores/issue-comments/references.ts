import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { column } from "../../db/column";
import type { ReferenceIds } from "../../db/reference-ids";
import type * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { ActivityReferences } from "../../issue-contract";
import { person } from "../../projects";
import type * as postgres from "../../schema";
import { issueReferenceFields } from "../../work-references";
import { isUuid } from "../../validation";
import { canReadDecisionApproval, type ApprovalReads } from "../decision-access/policy";
import { readableIds } from "../initiative-access/query";
import type { InitiativePolicy, initiativeAuthorisation } from "../initiative-access/policy";
import type { CommentTimelineEntry } from "./contract";

type References = typeof ActivityReferences.Type;
type Group = keyof References;
type Tables = Pick<typeof sqlite | typeof postgres, "issues" | "projects" | "labels" | "decisions">;
type Read = <A extends Record<string, unknown>>(
  statement: SQL,
) => Effect.Effect<readonly A[], EffectDrizzleQueryError>;
type Decision = References["decisions"][number] & {
  choices: (typeof postgres.decisions.$inferSelect)["choices"];
};

const fields: Readonly<Record<Group, readonly string[]>> = {
  decisions: ["decisionId"],
  issues: issueReferenceFields,
  labels: ["labelIds"],
  people: ["mentionUserIds", "workedBy"],
  projects: ["projectId", "sourceProjectId"],
};

function values(value: unknown): readonly string[] {
  return (Array.isArray(value) ? value : [value]).flatMap((entry: unknown) =>
    typeof entry === "string" && isUuid(entry) ? [entry.toLowerCase()] : [],
  );
}

function referenceIds(group: Group, events: readonly Record<string, unknown>[]) {
  return [...new Set(events.flatMap((data) => fields[group].flatMap((key) => values(data[key]))))];
}

type ReaderOptions = {
  member: Member;
  includeIds: ReferenceIds;
  policy: InitiativePolicy | null;
  approvals: Pick<ApprovalReads, "canReadTarget">;
  authorisation: Pick<ReturnType<typeof initiativeAuthorisation>, "usersInScope">;
  readPeople: (ids: string[]) => Effect.Effect<readonly Member[], EffectDrizzleQueryError>;
  readDecisions: (
    ids: readonly string[],
    readableProjects: SQL,
  ) => Effect.Effect<readonly Decision[], EffectDrizzleQueryError>;
};

function peopleReferences(
  { member, policy, authorisation, readPeople }: ReaderOptions,
  ids: string[],
  entries: readonly CommentTimelineEntry[],
) {
  return Effect.gen(function* () {
    // A timeline page can collect mentions from many posts. Bound native IN lists on both stores.
    const people: Member[] = [];
    for (let start = 0; start < ids.length; start += 500)
      people.push(...(yield* readPeople(ids.slice(start, start + 500))));
    const allowed = policy
      ? yield* authorisation.usersInScope(
          member.organisationId,
          policy.rows,
          people,
          new Set(policy.grants.keys()),
          false,
        )
      : undefined;
    const visible = new Map(
      people.filter(({ id }) => !allowed || allowed.has(id)).map((row) => [row.id, row]),
    );
    // Activity already shows each event's actor, including former members.
    for (const { actor } of entries) if (actor) visible.set(actor.id, actor);
    return [...visible.values()].map(person).filter((row) => row !== null);
  });
}

function decisionReferences(options: ReaderOptions, ids: string[], projects: SQL) {
  return Effect.gen(function* () {
    if (!ids.length) return [];
    const candidates = yield* options.readDecisions(ids, projects);
    const visible = yield* Effect.filter(candidates, ({ choices }) =>
      canReadDecisionApproval(options.approvals, options.policy, choices),
    );
    return visible.map(({ choices: _choices, ...row }) => row);
  });
}

export function timelineReferences(
  tables: Tables,
  read: Read,
  options: ReaderOptions,
  data: readonly Record<string, unknown>[],
  entries: readonly CommentTimelineEntry[],
) {
  const { issues, projects, labels } = tables;
  const { member, policy, includeIds } = options;
  const { readableProjects, readableIssues } = readableIds(projects, issues);
  const projectsInScope = readableProjects(member, policy);
  const issuesInScope = readableIssues(member, policy);
  const issueIds = referenceIds("issues", data);
  const projectIds = referenceIds("projects", data);
  const labelIds = referenceIds("labels", data);
  return Effect.all({
    issues: issueIds.length
      ? read<Omit<References["issues"][number], "archived"> & { archived: number }>(sql`
          select ${issues.id} as id, ${issues.identifier} as identifier, ${issues.title} as title,
            ${issues.summary} as summary, ${issues.type} as type,
            case when ${issues.archivedAt} is null then 0 else 1 end as archived
          from ${issues} where ${and(includeIds(issues.id, issueIds), inArray(issues.id, issuesInScope))}
        `).pipe(Effect.map((rows) => rows.map((row) => ({ ...row, archived: row.archived === 1 }))))
      : Effect.succeed([]),
    projects: projectIds.length
      ? read<References["projects"][number]>(sql`
          select ${projects.id} as id, ${projects.name} as name from ${projects}
          where ${and(includeIds(projects.id, projectIds), inArray(projects.id, projectsInScope))}
        `)
      : Effect.succeed([]),
    labels: labelIds.length
      ? read<References["labels"][number]>(sql`
          select ${labels.id} as id, ${labels.name} as name, ${labels.color} as color,
            ${labels.state} as state from ${labels}
          where ${and(eq(labels.organisationId, member.organisationId), includeIds(labels.id, labelIds))}
        `)
      : Effect.succeed([]),
    people: peopleReferences(options, referenceIds("people", data), entries),
    decisions: decisionReferences(options, referenceIds("decisions", data), projectsInScope),
  });
}

export function decisionReferenceQuery<D extends Tables["decisions"]>(
  decisions: D,
  org: string,
  includeIds: ReferenceIds,
) {
  return {
    selection: {
      id: column(decisions, "id"),
      identifier: column(decisions, "identifier"),
      title: column(decisions, "title"),
      status: column(decisions, "status"),
      choices: column(decisions, "choices"),
    },
    scope: (ids: readonly string[], projects: SQL) =>
      and(
        eq(decisions.organisationId, org),
        includeIds(decisions.id, ids),
        inArray(decisions.projectId, projects),
      ),
  };
}
