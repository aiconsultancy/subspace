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
import { documentVisibility } from "../project-document-references/access";
import { currentDocumentRevision } from "../project-document-references/query";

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

  const {
    projectDocuments: documents,
    projectDocumentRevisions: revisions,
    projectDocumentReferences: links,
  } = tables;
  const documentTitle = textMatch(revisions.title);
  const projectId = sql`(select ${projects.id} from ${projects} where ${and(visible, projectFilter)})`;
  const scopedDocuments = project
    ? inArray(
        documents.id,
        sql`(
    select ${documents.id} from ${documents}
    where ${and(eq(documents.organisationId, organisationId), eq(documents.homeProjectId, projectId))}
    union
    select ${links.documentId} from ${links}
    where ${and(eq(links.organisationId, organisationId), eq(links.projectId, projectId))}
  )`,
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
      inner join ${revisions} on ${currentDocumentRevision(tables)}
      where ${and(
        eq(documents.organisationId, organisationId),
        isNull(documents.archivedAt),
        documentVisibility[backend](member, policy),
        scopedDocuments,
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
