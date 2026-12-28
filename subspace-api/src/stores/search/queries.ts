import { and, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import {
  postgresLiteralSearch,
  sqliteLiteralSearch,
  sqliteRawLiteralSearch,
} from "../../db/literal-search";
import * as sqlite from "../../db/sqlite-schema";
import * as postgres from "../../schema";
import type { Member } from "../../identity";
import { isUuid } from "../../validation";
import { decisionQueries } from "../decision-reads/queries";
import type { InitiativePolicy } from "../initiative-access/policy";
import { visibleProjectFilter } from "../initiative-access/query";
import { issueJoins } from "../issue-list/query";
import { projectLeadJoin, projectScope } from "../project-lookup/query";
import { documentVisibility } from "../documents/access";
import { documentsLinkedTo } from "../documents/links";
import { currentRevisionPostgres } from "../documents/current-revision";
import { currentDocumentRevision } from "../documents/query";

export function searchQueries(
  backend: "postgres" | "sqlite",
  member: Member,
  policy: InitiativePolicy | null,
  query: { q: string; project?: string | undefined; limit: number },
) {
  const { organisationId } = member;
  const tables = backend === "postgres" ? postgres : sqlite;
  const { issues, issueAliases, projects, states, decisions, users } = tables;
  const { q, project, limit } = query;
  const first = q.toUpperCase();
  const titleMatch = postgresLiteralSearch(q);
  const keyMatch = sqliteLiteralSearch(q);
  const textMatch = backend === "postgres" ? titleMatch : sqliteRawLiteralSearch(q);
  const visible = and(
    eq(projects.organisationId, organisationId),
    visibleProjectFilter(policy, projects.id, projects.initiativeId),
  );
  const projectFilter = project ? projectScope(projects, organisationId, project) : undefined;
  const issueExact = isUuid(q)
    ? eq(issues.id, q.toLowerCase())
    : or(
        eq(issues.identifier, first),
        exists(sql`(select 1 from ${issueAliases}
          where ${and(
            eq(issueAliases.organisationId, organisationId),
            eq(issueAliases.identifier, first),
            eq(issueAliases.issueId, issues.id),
          )})`),
      );
  const joins = issueJoins(tables, organisationId);
  // Global search is not a service identity's (`ServiceAccess`), so its reader is unconfined.
  const decision = decisionQueries(tables, { organisationId });
  const decisionExact = eq(decisions.identifier, first);
  const projectExact = eq(projects.key, first);

  const { documents, documentRevisions: revisions } = tables;
  const documentTitle = textMatch(revisions.title);
  const projectId = sql`(select ${projects.id} from ${projects} where ${and(visible, projectFilter)})`;
  const documentScope = project
    ? or(
        eq(documents.homeProjectId, projectId),
        inArray(
          documents.id,
          documentsLinkedTo(tables, organisationId, { kind: "project", id: projectId }),
        ),
      )
    : undefined;

  return {
    issues: sql`select ${issues.id} as id, ${issues.identifier} as identifier,
        ${issues.type} as type, ${states.name} as "stateName", ${states.type} as "stateType",
        ${issues.title} as title, ${projects.key} as "projectKey"
      from ${issues}
      inner join ${projects} on ${joins.project}
      inner join ${states} on ${joins.state}
      where ${and(
        visible,
        eq(issues.organisationId, organisationId),
        projectFilter,
        isNull(issues.archivedAt),
        isNull(projects.archivedAt),
        or(
          issueExact,
          backend === "postgres" ? titleMatch(issues.title) : keyMatch(sqlite.issues.titleKey),
          backend === "postgres" ? titleMatch(issues.summary) : keyMatch(sqlite.issues.summaryKey),
        ),
      )}
      order by (${issueExact}) desc, ${issues.lastActivityAt} desc, ${issues.id}
      limit ${limit + 1}`,
    decisions: sql`select ${decisions.id} as id, ${decisions.identifier} as identifier,
        ${decisions.status} as status, cast(${decisions.decidedOn} as text) as "decidedOn",
        ${decisions.choices} is not null as "hasChoices",
        ${decisions.humanResponseRequired} as "humanResponseRequired",
        ${decisions.answerProvenance} is not null as "hasAnswerProvenance",
        coalesce(${decisions.acceptedAt}, ${decisions.rejectedAt}) as "outcomeAt",
        ${decisions.title} as title, ${projects.key} as "projectKey"
      from ${decisions}
      inner join ${projects} on ${decision.projectJoin}
      inner join ${users} on ${decision.actorJoin}
      where ${and(
        visible,
        eq(decisions.organisationId, organisationId),
        projectFilter,
        or(
          sql`substr(${decisions.identifier}, 1, ${first.length}) = ${first}`,
          backend === "postgres"
            ? titleMatch(decisions.title)
            : keyMatch(sqlite.decisions.titleKey),
          exists(
            sql`(select 1 from ${
              backend === "postgres"
                ? sql`jsonb_array_elements_text(${decisions.tags}) as tag(value)`
                : sql`json_each(${decisions.tags}) as tag`
            } where ${textMatch(sql`tag.value`)})`,
          ),
        ),
      )}
      order by (${decisionExact}) desc, ${decisions.createdAt} desc, ${decisions.id}
      limit ${limit + 1}`,
    documents: sql`select ${documents.id} as id, ${revisions.title} as title
      from ${documents}
      cross join ${
        // Both forms start from the documents. Otherwise every issue revision is searched too.
        backend === "postgres"
          ? sql`lateral ${currentRevisionPostgres}`
          : sql`${revisions} on ${currentDocumentRevision(tables)}`
      }
      where ${and(
        eq(documents.organisationId, organisationId),
        isNull(documents.archivedAt),
        documentVisibility[backend](member, policy),
        documentScope,
        or(documentTitle, textMatch(revisions.content)),
      )}
      order by (${documentTitle}) desc, ${revisions.createdAt} desc, ${documents.id}
      limit ${limit + 1}`,
    projects: sql`select ${projects.id} as id, ${projects.key} as key, ${projects.name} as name
      from ${projects}
      inner join ${users} on ${projectLeadJoin(projects, users)}
      where ${and(
        visible,
        isNull(projects.archivedAt),
        or(textMatch(projects.key), textMatch(projects.name)),
      )}
      order by (${projectExact}) desc, lower(${projects.name}), ${projects.id}
      limit ${limit + 1}`,
  };
}
