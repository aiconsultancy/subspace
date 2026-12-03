import { and, eq, inArray, isNull } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import type { Member } from "../../identity";
import {
  readableIssueIds,
  readableProjectIds,
  type InitiativePolicy,
} from "../../initiative-policy";
import { documentRevisions, issueDocuments, users } from "../../schema";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import type { DocumentReadStore } from "./contract";
import { documentReference } from "./policy";
import { visibleIssuePostgres } from "./visible-issue";

type Db = (typeof Database)["Service"];

/**
 * The PostgreSQL document reads of one caller, on a handle or the caller's transaction. Each read
 * takes the caller's initiative scope in the same snapshot, so a document outside it is not found.
 */
export function documentReadStorePostgres(db: Db, member: Member): DocumentReadStore {
  const organisationId = member.organisationId;
  const scoped = <A, E>(use: (policy: InitiativePolicy | null) => Effect.Effect<A, E>) =>
    Effect.flatMap(postgresInitiativeAuthorisation(db).scoped(member), use);
  const visible = (policy: InitiativePolicy | null) =>
    policy
      ? and(
          inArray(issueDocuments.originalProjectId, readableProjectIds(db, member, policy)),
          inArray(issueDocuments.issueId, readableIssueIds(db, member, policy)),
        )
      : undefined;
  const documents = () =>
    db
      .select({ doc: issueDocuments, rev: documentRevisions, author: users })
      .from(issueDocuments)
      .innerJoin(
        documentRevisions,
        and(
          eq(documentRevisions.organisationId, organisationId),
          eq(documentRevisions.documentId, issueDocuments.id),
          eq(documentRevisions.number, issueDocuments.currentRevision),
        ),
      )
      .innerJoin(
        users,
        and(eq(users.organisationId, organisationId), eq(users.id, issueDocuments.authorId)),
      );
  const revisions = (policy: InitiativePolicy | null, documentId: string, number?: number) =>
    db
      .select({ rev: documentRevisions, author: users })
      .from(documentRevisions)
      .innerJoin(
        users,
        and(eq(users.id, documentRevisions.authorId), eq(users.organisationId, organisationId)),
      )
      .where(
        and(
          eq(documentRevisions.organisationId, organisationId),
          eq(documentRevisions.documentId, documentId),
          number === undefined ? undefined : eq(documentRevisions.number, number),
          inArray(
            documentRevisions.documentId,
            db
              .select({ id: issueDocuments.id })
              .from(issueDocuments)
              .where(and(eq(issueDocuments.organisationId, organisationId), visible(policy))),
          ),
        ),
      );
  return {
    document: (reference) =>
      scoped((policy) => {
        const key = documentReference(reference);
        return documents()
          .where(
            and(
              eq(issueDocuments.organisationId, organisationId),
              key.kind === "id"
                ? eq(issueDocuments.id, key.value)
                : eq(issueDocuments.reference, key.value),
              visible(policy),
            ),
          )
          .pipe(Effect.map(([row]) => row));
      }),
    issueDocuments: (issueReference, filter) =>
      scoped((policy) =>
        Effect.gen(function* () {
          const issue = yield* visibleIssuePostgres(db, member, policy, issueReference);
          if (!issue) return undefined;
          const rows = yield* documents().where(
            and(
              eq(issueDocuments.organisationId, organisationId),
              eq(issueDocuments.issueId, issue.id),
              filter.type ? eq(issueDocuments.type, filter.type) : undefined,
              filter.includeArchived ? undefined : isNull(issueDocuments.archivedAt),
              visible(policy),
            ),
          );
          return { issueId: issue.id, rows };
        }),
      ),
    revisions: (documentId, number) => scoped((policy) => revisions(policy, documentId, number)),
  };
}
