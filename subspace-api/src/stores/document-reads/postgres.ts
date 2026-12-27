import { readProject } from "../../projects";
import { postgresLiteralSearch } from "../../db/literal-search";
import { and, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import type { Member } from "../../identity";
import {
  readableIssueExists,
  readableProjectIds,
  type InitiativePolicy,
} from "../../initiative-policy";
import {
  documentRevisions,
  documents as stored,
  issueDocuments,
  issues,
  users,
} from "../../schema";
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
  const query = documentQueries(
    { documents: stored, issueDocuments, documentRevisions, issues, users },
    organisationId,
  );
  const scoped = <A, E>(use: (policy: InitiativePolicy | null) => Effect.Effect<A, E>) =>
    Effect.flatMap(postgresInitiativeAuthorisation(db).scoped(member), use);
  const visible = (policy: InitiativePolicy | null) =>
    policy
      ? and(
          inArray(issueDocuments.originalProjectId, readableProjectIds(member, policy)),
          readableIssueExists(member, policy, stored.homeIssueId),
        )
      : undefined;
  const documents = () =>
    db
      .select({ doc: query.document, rev: documentRevisions, author: users })
      .from(stored)
      .innerJoin(issueDocuments, query.metadataJoin)
      .innerJoin(documentRevisions, query.currentRevisionJoin)
      .innerJoin(users, query.authorJoin);
  const revisions = (policy: InitiativePolicy | null, documentId: string, number?: number) =>
    db
      .select({ rev: documentRevisions, author: users })
      .from(documentRevisions)
      .innerJoin(users, query.revisionAuthorJoin)
      .where(query.revisions(documentId, number, visible(policy)));
  return {
    document: (reference) =>
      scoped((policy) =>
        documents()
          .where(query.byReference(reference, visible(policy)))
          .pipe(Effect.map(([row]) => row)),
      ),
    projectDocuments: (reference, search, anchor, take) =>
      Effect.gen(function* () {
        const { project, policy } = yield* readProject(db, member, reference);
        const created = sql`date_trunc('milliseconds', ${stored.createdAt})`;
        const page = query.projectDocuments(
          project.id,
          visible(policy),
          created,
          anchor,
          search ? postgresLiteralSearch(search) : undefined,
        );
        const rows = yield* db
          .select({
            doc: query.document,
            rev: query.documentMetadata,
            author: users,
            issueReference: issues.identifier,
          })
          .from(stored)
          .innerJoin(issueDocuments, query.metadataJoin)
          .innerJoin(issues, query.issueJoin)
          .innerJoin(documentRevisions, query.currentRevisionJoin)
          .innerJoin(users, query.authorJoin)
          .where(page.where)
          .orderBy(...page.order)
          .limit(take);
        return { rows };
      }),
    issueDocuments: (issueReference, filter) =>
      scoped((policy) =>
        Effect.gen(function* () {
          const issue = yield* lookupReadableIssuePostgres(db, member, policy, issueReference);
          if (!issue) return undefined;
          const rows = yield* db
            .select({ doc: query.document, rev: query.documentMetadata, author: users })
            .from(stored)
            .innerJoin(issueDocuments, query.metadataJoin)
            .innerJoin(documentRevisions, query.currentRevisionJoin)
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
          .from(documentRevisions)
          .innerJoin(users, query.revisionAuthorJoin)
          .where(query.revisions(documentId, undefined, visible(policy))),
      ),
  };
}
