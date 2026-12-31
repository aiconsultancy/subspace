import type {
  AppendSqliteIssueActivity,
  IssueActivityPublisher,
  SqliteIssueActivity,
  SqliteIssueTransaction,
} from "../issue-activity/sqlite";
import { issueEditsSqlite } from "../issue-edits/sqlite";
import { readableIssue } from "../issue-scope/policy";
import { issueScopeReadsSqlite } from "../issue-scope/sqlite";
import { changeLinkRows } from "./links";
import { and, desc, eq, getColumns, sql, type SQLWrapper } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteRawLiteralSearch } from "../../db/literal-search";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { readProjectSqlite } from "../../projects";
import { lookupDocumentTypeSqlite } from "../document-types/sqlite";
import { recordAuditSqlite } from "../audit/sqlite";
import type { InitiativePolicy } from "../initiative-access/policy";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { mentionPeopleSqlite } from "../mention-people/sqlite";
import { documentVisibility } from "./access";
import { favouriteEdits } from "./favourites";
import { reviewQueries } from "./review-queries";
import { transferQueries } from "./transfer-queries";
import { templateQueries } from "./template-queries";
import type {
  DocumentDiscussionReads,
  DocumentDiscussionWrites,
  DocumentRevisionReads,
  DocumentStorage,
  ProjectDocumentEdits,
  ProjectDocumentReads,
  ProjectDocumentStore,
} from "./contract";
import { documentCommentQueries } from "./comment-query";
import { documentFollowers } from "./followers";
import { documentRevisionQueries, projectDocumentQueries } from "./query";
import { readDocumentSnippets } from "./snippets";
import { documentReadStoreSqlite } from "../document-reads/sqlite";
import { documentPath, treeEdits } from "./tree-queries";
import { documentUses, documentUsesQuery, type UseRow } from "./uses";

const {
  initiatives,
  documentRevisions: revisions,
  projectDocumentTypes: types,
  documents,
  documentComments: comments,
  documentSubscriptions: subscriptions,
  documentTemplates: templates,
  projects,
} = sqlite;
const { content: _content, ...templateSummary } = getColumns(templates);

export const documentDialect = {
  visibility: documentVisibility.sqlite,
  search: sqliteRawLiteralSearch,
  milliseconds: (time: SQLWrapper) => time,
  folded: (title: SQLWrapper) => sql`lower(${title})`,
};

/** The revision reads of one caller, for a document of any home that they can read. */
export function documentRevisionReadsSqlite(
  tx: Pick<SqliteDatabase, "select">,
  member: Member,
): DocumentRevisionReads {
  const query = documentRevisionQueries(sqlite, member.organisationId.toLowerCase());
  return {
    revisions: (documentId, through, limit) =>
      tx
        .select(query.fields)
        .from(revisions)
        .where(query.through(documentId, through))
        .orderBy(desc(revisions.number))
        .limit(limit),
    revision: (documentId, key) =>
      tx
        .select({ ...query.fields, content: revisions.content })
        .from(revisions)
        .where(query.byKey(documentId, key))
        .pipe(Effect.map(([row]) => row)),
    revisionIds: (documentId, numbers) =>
      tx
        .select({ id: revisions.id, number: revisions.number })
        .from(revisions)
        .where(query.byNumbers(documentId, numbers))
        .pipe(Effect.map((rows) => new Map(rows.map((row) => [row.number, row.id])))),
    people: (ids) => mentionPeopleSqlite(tx, member.organisationId, ids),
  };
}

function commentReadsSqlite(tx: SqliteIssueTransaction, member: Member): DocumentDiscussionReads {
  const query = documentCommentQueries(sqlite, member, documentDialect.milliseconds);
  return {
    comment: (documentId, id) =>
      tx
        .select(query.fields)
        .from(comments)
        .where(query.row(documentId, id))
        .pipe(Effect.map(([row]) => row)),
    comments: (documentId, { root, after }, limit) =>
      tx
        .select(query.fields)
        .from(comments)
        .where(query.page(documentId, root, after))
        .orderBy(...query.ordering)
        .limit(limit),
    subscription: (documentId) =>
      tx
        .select(query.subscription.fields)
        .from(subscriptions)
        .where(query.subscription.own(documentId))
        .pipe(Effect.map(([row]) => row)),
  };
}

function projectDocumentReadsSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
  policy: InitiativePolicy | null,
): ProjectDocumentReads {
  const query = projectDocumentQueries(sqlite, documentDialect, member, policy);
  const templateQuery = templateQueries(sqlite, member, policy);
  const authorisation = sqliteInitiativeAuthorisation(tx);
  return {
    ...transferQueries(member, (statement) => tx.all(statement)),
    actor: member,
    policy,
    project: (reference) => readProjectSqlite(tx, member, reference),
    issue: (reference) => readableIssue(issueScopeReadsSqlite(tx), member, reference),
    requireProjectWrite: (project) => authorisation.requireProjectWrite(member, project),
    requireInitiativeWrite: (id) => authorisation.requireInitiativeWrite(member, id),
    documents: (filter, order, limit) => {
      const rows = tx
        .select(query.fields(filter.host))
        // CROSS JOIN starts from the documents, so SQLite never reads every issue revision.
        .from(documents)
        .crossJoin(revisions)
        .leftJoin(types, query.type)
        .leftJoin(projects, query.homeProject)
        .leftJoin(initiatives, query.homeInitiative)
        .where(and(query.currentRevision, query.page(filter, order)))
        .orderBy(...query.ordering(order));
      return limit === undefined ? rows : rows.limit(limit);
    },
    snippets: (ids, text) =>
      readDocumentSnippets(
        "sqlite",
        (statement) => tx.all(statement),
        member.organisationId,
        ids,
        text,
      ),
    path: (id) => tx.all(documentPath(member.organisationId, id)),
    countDocuments: (filter) =>
      tx
        .select(query.count)
        .from(documents)
        .crossJoin(revisions)
        .where(and(query.currentRevision, query.matches(filter)))
        .pipe(Effect.map(([row]) => row?.count ?? 0)),
    uses: (ids, limit, after) =>
      ids.length
        ? tx
            .all<UseRow>(
              documentUsesQuery(sqlite, member.organisationId, policy, ids, { limit, after }),
            )
            .pipe(Effect.map((rows) => documentUses(rows, limit)))
        : Effect.succeed(new Map()),
    template: (id) =>
      tx
        .select({ template: templates, project: templateQuery.project })
        .from(templates)
        .leftJoin(projects, templateQuery.projectJoin)
        .where(templateQuery.byId(id))
        .pipe(Effect.map(([row]) => row)),
    templates: (projectId) =>
      tx
        .select({ template: templateSummary, project: templateQuery.project })
        .from(templates)
        .leftJoin(projects, templateQuery.projectJoin)
        .where(templateQuery.inHome(projectId)),
    ...documentRevisionReadsSqlite(tx, member),
    ...commentReadsSqlite(tx, member),
  };
}

export function documentStorageSqlite(
  tx: Pick<SqliteDatabase, "insert" | "update">,
  member: Member,
): DocumentStorage {
  const organisationId = member.organisationId.toLowerCase();
  return {
    insertDocument: (values) =>
      tx
        .insert(documents)
        .values({ organisationId, authorId: member.id.toLowerCase(), ...values })
        .returning({ createdAt: documents.createdAt })
        .pipe(Effect.map(([row]) => row!.createdAt)),
    insertRevision: (values) =>
      tx
        .insert(revisions)
        .values({ organisationId, authorId: member.id.toLowerCase(), ...values })
        .pipe(Effect.asVoid),
    updateDocument: (id, changes) =>
      tx
        .update(documents)
        .set(changes)
        .where(and(eq(documents.organisationId, organisationId), eq(documents.id, id)))
        .pipe(Effect.asVoid),
  };
}

function commentWritesSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
  publishAfterCommit: IssueActivityPublisher,
): DocumentDiscussionWrites {
  const { organisationId, id: authorId } = member;
  return {
    insertComment: (values) =>
      tx
        .insert(comments)
        .values({ organisationId, authorId, ...values })
        .pipe(Effect.asVoid),
    updateComment: (id, changes) =>
      tx
        .update(comments)
        .set(changes)
        .where(and(eq(comments.organisationId, organisationId), eq(comments.id, id)))
        .pipe(Effect.asVoid),
    ...documentFollowers(
      sqlite,
      member,
      (statement) => tx.all(statement),
      publishAfterCommit,
      true,
    ),
    audit: (fields) => recordAuditSqlite(tx, member, fields).pipe(Effect.asVoid),
  };
}

function editsSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
  policy: InitiativePolicy | null,
  append: AppendSqliteIssueActivity,
  publishAfterCommit: IssueActivityPublisher,
): ProjectDocumentEdits {
  const { organisationId } = member;
  const query = projectDocumentQueries(sqlite, documentDialect, member, policy);
  return {
    ...projectDocumentReadsSqlite(tx, member, policy),
    ...treeEdits(organisationId, (statement) => tx.all(statement)),
    issueDocument: documentReadStoreSqlite(tx, member).document,
    ...transferQueries(member, (statement) => tx.all(statement)),
    ...reviewQueries(member, sqliteInitiativeAuthorisation(tx), (statement) => tx.all(statement)),
    ownsInitiative: (id) =>
      tx
        .select({ id: initiatives.id })
        .from(initiatives)
        .where(query.ownedInitiative(id))
        .pipe(Effect.map((rows) => rows.length > 0)),
    documentType: lookupDocumentTypeSqlite(tx),
    ...documentStorageSqlite(tx, member),
    ...commentWritesSqlite(tx, member, publishAfterCommit),
    changeLinks: (target, ids, attach) =>
      tx
        .all(changeLinkRows(sqlite, organisationId, target, ids, attach))
        .pipe(Effect.map((rows) => rows.length)),
    insertTemplate: (values) =>
      tx
        .insert(templates)
        .values({ organisationId, ...values })
        .pipe(Effect.asVoid),
    updateTemplate: (id, changes) =>
      tx
        .update(templates)
        .set({ ...changes, updatedAt: sqlite.epochMilliseconds })
        .where(and(eq(templates.organisationId, organisationId), eq(templates.id, id)))
        .pipe(Effect.asVoid),
    issueEdits: issueEditsSqlite(tx, member, append, publishAfterCommit),
    bumpProject: (projectId, version) =>
      tx
        .update(projects)
        .set({ version, updatedAt: sqlite.epochMilliseconds })
        .where(query.project(projectId))
        .pipe(Effect.asVoid),
  };
}

export const projectDocumentEditsSqlite = (
  tx: SqliteIssueTransaction,
  actor: Member,
  append: AppendSqliteIssueActivity,
  publishAfterCommit: IssueActivityPublisher,
) =>
  Effect.map(sqliteInitiativeAuthorisation(tx).scoped(actor), (policy) =>
    editsSqlite(tx, actor, policy, append, publishAfterCommit),
  );

export function projectDocumentStoreSqlite({
  db,
  withIssueActivity,
  publishAfterCommit,
}: SqliteIssueActivity): ProjectDocumentStore {
  const transaction: ProjectDocumentStore["transaction"] = (member, work) =>
    withIssueActivity((tx, append) =>
      Effect.gen(function* () {
        const actor = yield* sqliteInitiativeAuthorisation(tx).currentActor(member);
        return yield* work(
          yield* projectDocumentEditsSqlite(tx, actor, append, publishAfterCommit),
        );
      }),
    );
  return {
    reads: (member, work) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          Effect.flatMap(sqliteInitiativeAuthorisation(tx).scoped(member), (policy) =>
            work(projectDocumentReadsSqlite(tx, member, policy)),
          ),
        ),
      ),
    transaction,
    favouritesTransaction: (member, work) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const authorisation = sqliteInitiativeAuthorisation(tx);
          const actor = yield* authorisation.currentActor(member);
          const policy = yield* authorisation.scoped(actor);
          return yield* work({
            documents: projectDocumentReadsSqlite(tx, actor, policy).documents,
            ...favouriteEdits(actor, (statement) => tx.all(statement)),
          });
        }),
      ),
  };
}
