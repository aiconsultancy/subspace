import { readProject } from "../../projects";
import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import type { Member } from "../../identity";
import {
  readableIssueIds,
  readableProjectIds,
  type InitiativePolicy,
} from "../../initiative-policy";
import { documentRevisions, issueDocuments, issues, users } from "../../schema";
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
  const query = documentQueries({ issueDocuments, documentRevisions, users }, organisationId);
  const scoped = <A, E>(use: (policy: InitiativePolicy | null) => Effect.Effect<A, E>) =>
    Effect.flatMap(postgresInitiativeAuthorisation(db).scoped(member), use);
  const visible = (policy: InitiativePolicy | null) =>
    policy
      ? and(
          inArray(issueDocuments.originalProjectId, readableProjectIds(member, policy)),
          inArray(issueDocuments.issueId, readableIssueIds(member, policy)),
        )
      : undefined;
  const documents = () =>
    db
      .select({ doc: issueDocuments, rev: documentRevisions, author: users })
      .from(issueDocuments)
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
          .where(query.document(reference, visible(policy)))
          .pipe(Effect.map(([row]) => row)),
      ),
    projectDocuments: (reference) =>
      scoped((policy) =>
        Effect.gen(function* () {
          const { project } = yield* readProject(db, member, reference);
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
            .innerJoin(documentRevisions, query.currentRevisionJoin)
            .innerJoin(users, query.authorJoin)
            .where(
              and(
                eq(issueDocuments.organisationId, organisationId),
                eq(issues.projectId, project.id),
                visible(policy),
              ),
            );
          return { projectId: project.id, rows };
        }),
      ),
    issueDocuments: (issueReference, filter) =>
      scoped((policy) =>
        Effect.gen(function* () {
          const issue = yield* lookupReadableIssuePostgres(db, member, policy, issueReference);
          if (!issue) return undefined;
          const rows = yield* db
            .select({ doc: issueDocuments, rev: query.documentMetadata, author: users })
            .from(issueDocuments)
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
