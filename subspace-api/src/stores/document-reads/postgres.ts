import { readProject } from "../../projects";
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
  projectDocumentTypes,
  users,
} from "../../schema";
import {
  lookupReadableIssuePostgres,
  postgresInitiativeAuthorisation,
} from "../initiative-access/postgres";
import { issueDocumentVisible } from "../documents/issue-home";
import { currentRevisionPostgres } from "../documents/current-revision";
import { documentDialect, documentRevisionReadsPostgres } from "../documents/postgres";
import type { DocumentReadStore } from "./contract";
import { documentQueries } from "./queries";

type Db = (typeof Database)["Service"];

/**
 * The PostgreSQL document reads of one caller, on a handle or the caller's transaction. Each read
 * takes the caller's initiative scope in the same snapshot, so a document outside it is not found.
 * A supplied policy must belong to that snapshot; omit it on other reads.
 */
export function documentReadStorePostgres(
  db: Db,
  member: Member,
  snapshotPolicy?: InitiativePolicy | null,
): DocumentReadStore {
  const organisationId = member.organisationId;
  const query = documentQueries(
    { documents: stored, issueDocuments, documentRevisions, issues, projectDocumentTypes, users },
    organisationId,
    documentDialect,
  );
  const scoped = <A, E>(use: (policy: InitiativePolicy | null) => Effect.Effect<A, E>) =>
    snapshotPolicy === undefined
      ? Effect.flatMap(postgresInitiativeAuthorisation(db).scoped(member), use)
      : use(snapshotPolicy);
  const visible = (policy: InitiativePolicy | null) =>
    policy
      ? issueDocumentVisible(
          { issueDocuments },
          readableProjectIds(member, policy),
          readableIssueExists(member, policy, stored.homeIssueId),
        )
      : undefined;
  /** Each document with its issue and current revision. Lists leave out the text. */
  const documents = <R extends typeof documentRevisions | typeof query.documentMetadata>(rev: R) =>
    db
      .select({
        doc: query.document,
        rev,
        author: users,
        documentType: projectDocumentTypes,
        issueReference: issues.identifier,
      })
      .from(stored)
      .innerJoin(issueDocuments, query.metadataJoin)
      .innerJoin(issues, query.issueJoin)
      .innerJoin(users, query.authorJoin)
      .crossJoinLateral(currentRevisionPostgres)
      .leftJoin(projectDocumentTypes, query.typeJoin);
  const revisions = (policy: InitiativePolicy | null, documentId: string, number?: number) =>
    db
      .select({ rev: documentRevisions, author: users })
      .from(documentRevisions)
      .innerJoin(users, query.revisionAuthorJoin)
      .where(query.revisions(documentId, number, visible(policy)));
  return {
    issue: (reference) =>
      scoped((policy) => lookupReadableIssuePostgres(db, member, policy, reference)),
    document: (reference) =>
      scoped((policy) =>
        documents(documentRevisions)
          .where(query.byReference(reference, visible(policy)))
          .pipe(Effect.map(([row]) => row)),
      ),
    projectDocuments: (reference, search, anchor, take) =>
      Effect.gen(function* () {
        const { project, policy } = yield* readProject(db, member, reference, snapshotPolicy);
        const rows = yield* documents(query.documentMetadata)
          .where(query.projectDocuments(project.id, visible(policy), anchor, search))
          .orderBy(...query.newestFirst)
          .limit(take);
        return { rows };
      }),
    issueDocuments: (issueId, filter, page) =>
      scoped((policy) => {
        const rows = documents(query.documentMetadata).where(
          query.issueDocuments(issueId, filter, visible(policy), page?.after),
        );
        return page ? rows.orderBy(...query.newestFirst).limit(page.take) : rows;
      }),
    revisions: (documentId, number) => scoped((policy) => revisions(policy, documentId, number)),
    revisionMetadata: (documentId) =>
      scoped((policy) =>
        db
          .select({ rev: query.revisionMetadata, author: users })
          .from(documentRevisions)
          .innerJoin(users, query.revisionAuthorJoin)
          .where(query.revisions(documentId, undefined, visible(policy))),
      ),
    history: documentRevisionReadsPostgres(db, member),
  };
}
