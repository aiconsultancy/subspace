import { readProject } from "../../projects";
import { postgresLiteralSearch } from "../../db/literal-search";
import { and, eq, inArray, gt, lt, desc, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import type { Member } from "../../identity";
import {
  readableIssueExists,
  readableProjectIds,
  type InitiativePolicy,
} from "../../initiative-policy";
import { issueDocumentRevisions, issueDocuments, issues, users } from "../../schema";
import {
  lookupReadableIssuePostgres,
  postgresInitiativeAuthorisation,
} from "../initiative-access/postgres";
import type { DocumentReadStore } from "./contract";
import { documentQueries } from "./queries";

type Db = (typeof Database)["Service"];

/**
 * The PostgreSQL document reads of one caller, on a handle or the caller's transaction. Each read
 * takes the caller's initiative scope in the same snapshot, so a document outside it is not found.
 */
export function documentReadStorePostgres(db: Db, member: Member): DocumentReadStore {
  const organisationId = member.organisationId;
  const query = documentQueries({ issueDocuments, issueDocumentRevisions, users }, organisationId);
  const scoped = <A, E>(use: (policy: InitiativePolicy | null) => Effect.Effect<A, E>) =>
    Effect.flatMap(postgresInitiativeAuthorisation(db).scoped(member), use);
  const visible = (policy: InitiativePolicy | null) =>
    policy
      ? and(
          inArray(issueDocuments.originalProjectId, readableProjectIds(member, policy)),
          readableIssueExists(member, policy, issueDocuments.issueId),
        )
      : undefined;
  const documents = () =>
    db
      .select({ doc: issueDocuments, rev: issueDocumentRevisions, author: users })
      .from(issueDocuments)
      .innerJoin(issueDocumentRevisions, query.currentRevisionJoin)
      .innerJoin(users, query.authorJoin);
  const revisions = (policy: InitiativePolicy | null, documentId: string, number?: number) =>
    db
      .select({ rev: issueDocumentRevisions, author: users })
      .from(issueDocumentRevisions)
      .innerJoin(users, query.revisionAuthorJoin)
      .where(query.revisions(documentId, number, visible(policy)));
  return {
    document: (reference) =>
      scoped((policy) =>
        documents()
          .where(query.document(reference, visible(policy)))
          .pipe(Effect.map(([row]) => row)),
      ),
    projectDocuments: (reference, search, anchor, take) =>
      Effect.gen(function* () {
        const { project, policy } = yield* readProject(db, member, reference);
        const created = sql`date_trunc('milliseconds', ${issueDocuments.createdAt})`;
        const after = anchor && sql.param(anchor.createdAt, issueDocuments.createdAt);
        const matches = postgresLiteralSearch(search);
        const rows = yield* db
          .select({
            doc: issueDocuments,
            rev: query.documentMetadata,
            author: users,
            issueReference: issues.identifier,
          })
          .from(issueDocuments)
          .innerJoin(
            issues,
            and(
              eq(issues.id, issueDocuments.issueId),
              eq(issues.organisationId, issueDocuments.organisationId),
            ),
          )
          .innerJoin(issueDocumentRevisions, query.currentRevisionJoin)
          .innerJoin(users, query.authorJoin)
          .where(
            and(
              eq(issueDocuments.organisationId, organisationId),
              eq(issues.projectId, project.id),
              visible(policy),
              anchor && after
                ? or(lt(created, after), and(eq(created, after), gt(issueDocuments.id, anchor.id)))
                : undefined,
              search
                ? or(
                    matches(issueDocumentRevisions.title),
                    matches(issueDocuments.reference),
                    matches(issues.identifier),
                    matches(issueDocuments.subtype),
                    matches(sql`${issueDocuments.type}::text`),
                  )
                : undefined,
            ),
          )
          .orderBy(desc(created), issueDocuments.id)
          .limit(take);
        return { rows };
      }),
    issueDocuments: (issueReference, filter) =>
      scoped((policy) =>
        Effect.gen(function* () {
          const issue = yield* lookupReadableIssuePostgres(db, member, policy, issueReference);
          if (!issue) return undefined;
          const rows = yield* db
            .select({ doc: issueDocuments, rev: query.documentMetadata, author: users })
            .from(issueDocuments)
            .innerJoin(issueDocumentRevisions, query.currentRevisionJoin)
            .innerJoin(users, query.authorJoin)
            .where(query.issueDocuments(issue.id, filter, visible(policy)));
          return { issueId: issue.id, rows };
        }),
      ),
    revisions: (documentId, number) => scoped((policy) => revisions(policy, documentId, number)),
    revisionMetadata: (documentId) =>
      scoped((policy) =>
        db
          .select({ rev: query.revisionMetadata, author: users })
          .from(issueDocumentRevisions)
          .innerJoin(users, query.revisionAuthorJoin)
          .where(query.revisions(documentId, undefined, visible(policy))),
      ),
  };
}
