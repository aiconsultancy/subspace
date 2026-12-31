import { issueEditsPostgres } from "../issue-edits/postgres";
import { readableIssue } from "../issue-scope/policy";
import { issueScopeReadsPostgres } from "../issue-scope/postgres";
import { changeLinkRows } from "./links";
import { and, desc, eq, getColumns, sql, type SQLWrapper } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import { postgresLiteralSearch } from "../../db/literal-search";
import type { Member } from "../../identity";
import { mentionPeople } from "../../mentions";
import { lockInitiativeWrites, lockOrganisation } from "../../organisation-lock";
import { readProject } from "../../projects";
import * as postgres from "../../schema";
import { lookupDocumentTypePostgres } from "../document-types/postgres";
import { recordAuditPostgres } from "../audit/postgres";
import type { InitiativePolicy } from "../initiative-access/policy";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import { documentVisibility } from "./access";
import { favouriteEdits } from "./favourites";
import { reviewQueries } from "./review-queries";
import { transferQueries } from "./transfer-queries";
import { templateQueries } from "./template-queries";
import { readDocumentSnippets } from "./snippets";
import { currentRevisionPostgres } from "./current-revision";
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
import { documentReadStorePostgres } from "../document-reads/postgres";
import { documentPath, treeEdits } from "./tree-queries";
import { documentUses, documentUsesQuery, type UseRow } from "./uses";

type Db = (typeof Database)["Service"];

const {
  initiatives,
  documentRevisions: revisions,
  projectDocumentTypes: types,
  documents,
  documentComments: comments,
  documentSubscriptions: subscriptions,
  documentTemplates: templates,
  projects,
} = postgres;
const { content: _content, ...templateSummary } = getColumns(templates);

export const documentDialect = {
  visibility: documentVisibility.postgres,
  search: postgresLiteralSearch,
  milliseconds: (time: SQLWrapper) => sql`date_trunc('milliseconds', ${time})`,
  folded: (title: SQLWrapper) => sql`lower(${title} collate "C")`,
};

/** The revision reads of one caller, for a document of any home that they can read. */
export function documentRevisionReadsPostgres(db: Db, member: Member): DocumentRevisionReads {
  const query = documentRevisionQueries(postgres, member.organisationId);
  return {
    revisions: (documentId, through, limit) =>
      db
        .select(query.fields)
        .from(revisions)
        .where(query.through(documentId, through))
        .orderBy(desc(revisions.number))
        .limit(limit),
    revision: (documentId, key) =>
      db
        .select({ ...query.fields, content: revisions.content })
        .from(revisions)
        .where(query.byKey(documentId, key))
        .pipe(Effect.map(([row]) => row)),
    revisionIds: (documentId, numbers) =>
      db
        .select({ id: revisions.id, number: revisions.number })
        .from(revisions)
        .where(query.byNumbers(documentId, numbers))
        .pipe(Effect.map((rows) => new Map(rows.map((row) => [row.number, row.id])))),
    people: (ids) => mentionPeople(db, member, [...ids]),
  };
}

function commentReadsPostgres(db: Db, member: Member): DocumentDiscussionReads {
  const query = documentCommentQueries(postgres, member, documentDialect.milliseconds);
  return {
    comment: (documentId, id) =>
      db
        .select(query.fields)
        .from(comments)
        .where(query.row(documentId, id))
        .pipe(Effect.map(([row]) => row)),
    comments: (documentId, { root, after }, limit) =>
      db
        .select(query.fields)
        .from(comments)
        .where(query.page(documentId, root, after))
        .orderBy(...query.ordering)
        .limit(limit),
    subscription: (documentId) =>
      db
        .select(query.subscription.fields)
        .from(subscriptions)
        .where(query.subscription.own(documentId))
        .pipe(Effect.map(([row]) => row)),
  };
}

function projectDocumentReadsPostgres(
  db: Db,
  member: Member,
  policy: InitiativePolicy | null,
): ProjectDocumentReads {
  const query = projectDocumentQueries(postgres, documentDialect, member, policy);
  const templateQuery = templateQueries(postgres, member, policy);
  const authorisation = postgresInitiativeAuthorisation(db);
  return {
    ...transferQueries(member, (statement) => db.execute(statement, "objects")),
    actor: member,
    policy,
    project: (reference) => readProject(db, member, reference),
    issue: (reference) => readableIssue(issueScopeReadsPostgres(db), member, reference),
    requireProjectWrite: (project) => authorisation.requireProjectWrite(member, project),
    requireInitiativeWrite: (id) => authorisation.requireInitiativeWrite(member, id),
    documents: (filter, order, limit) => {
      const rows = db
        .select(query.fields(filter.host))
        .from(documents)
        .crossJoinLateral(currentRevisionPostgres)
        .leftJoin(types, query.type)
        .leftJoin(projects, query.homeProject)
        .leftJoin(initiatives, query.homeInitiative)
        .where(query.page(filter, order))
        .orderBy(...query.ordering(order));
      return limit === undefined ? rows : rows.limit(limit);
    },
    snippets: (ids, text) =>
      readDocumentSnippets(
        "postgres",
        (statement) => db.execute(statement, "objects"),
        member.organisationId,
        ids,
        text,
      ),
    path: (id) => db.execute(documentPath(member.organisationId, id), "objects"),
    countDocuments: (filter) =>
      db
        .select(query.count)
        .from(documents)
        .crossJoinLateral(currentRevisionPostgres)
        .where(query.matches(filter))
        .pipe(Effect.map(([row]) => row?.count ?? 0)),
    uses: (ids, limit, after) =>
      ids.length
        ? db
            .execute<UseRow>(
              documentUsesQuery(postgres, member.organisationId, policy, ids, { limit, after }),
              "objects",
            )
            .pipe(Effect.map((rows) => documentUses(rows, limit)))
        : Effect.succeed(new Map()),
    template: (id) =>
      db
        .select({ template: templates, project: templateQuery.project })
        .from(templates)
        .leftJoin(projects, templateQuery.projectJoin)
        .where(templateQuery.byId(id))
        .pipe(Effect.map(([row]) => row)),
    templates: (projectId) =>
      db
        .select({ template: templateSummary, project: templateQuery.project })
        .from(templates)
        .leftJoin(projects, templateQuery.projectJoin)
        .where(templateQuery.inHome(projectId)),
    ...documentRevisionReadsPostgres(db, member),
    ...commentReadsPostgres(db, member),
  };
}

export function documentStoragePostgres(tx: Db, member: Member): DocumentStorage {
  const organisationId = member.organisationId;
  return {
    insertDocument: (values) =>
      tx
        .insert(documents)
        .values({ organisationId, authorId: member.id, ...values })
        .returning({ createdAt: documents.createdAt })
        .pipe(Effect.map(([row]) => row!.createdAt)),
    insertRevision: (values) =>
      tx
        .insert(revisions)
        .values({ organisationId, authorId: member.id, ...values })
        .pipe(Effect.asVoid),
    updateDocument: (id, changes) =>
      tx
        .update(documents)
        .set(changes)
        .where(and(eq(documents.organisationId, organisationId), eq(documents.id, id)))
        .pipe(Effect.asVoid),
  };
}

function commentWritesPostgres(tx: Db, member: Member): DocumentDiscussionWrites {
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
      postgres,
      member,
      (statement) => tx.execute(statement, "objects"),
      (payload) =>
        tx.execute(sql`select pg_notify('subspace_issues', ${payload})`).pipe(Effect.asVoid),
    ),
    audit: (fields) => recordAuditPostgres(tx, member, fields).pipe(Effect.asVoid),
  };
}

function editsPostgres(
  tx: Db,
  member: Member,
  policy: InitiativePolicy | null,
): ProjectDocumentEdits {
  const { organisationId } = member;
  const query = projectDocumentQueries(postgres, documentDialect, member, policy);
  return {
    ...projectDocumentReadsPostgres(tx, member, policy),
    ...treeEdits(organisationId, (statement) => tx.execute(statement, "objects")),
    issueDocument: documentReadStorePostgres(tx, member).document,
    ...transferQueries(member, (statement) => tx.execute(statement, "objects")),
    ...reviewQueries(member, postgresInitiativeAuthorisation(tx), (statement) =>
      tx.execute(statement, "objects"),
    ),
    ownsInitiative: (id) =>
      tx
        .select({ id: initiatives.id })
        .from(initiatives)
        .where(query.ownedInitiative(id))
        .pipe(Effect.map((rows) => rows.length > 0)),
    documentType: lookupDocumentTypePostgres(tx),
    ...documentStoragePostgres(tx, member),
    ...commentWritesPostgres(tx, member),
    changeLinks: (target, ids, attach) =>
      tx
        .execute(changeLinkRows(postgres, organisationId, target, ids, attach), "objects")
        .pipe(Effect.map((rows) => rows.length)),
    insertTemplate: (values) =>
      tx
        .insert(templates)
        .values({ organisationId, ...values })
        .pipe(Effect.asVoid),
    updateTemplate: (id, changes) =>
      tx
        .update(templates)
        .set({ ...changes, updatedAt: sql`now()` })
        .where(and(eq(templates.organisationId, organisationId), eq(templates.id, id)))
        .pipe(Effect.asVoid),
    issueEdits: issueEditsPostgres(tx, member),
    bumpProject: (projectId, version) =>
      tx
        .update(projects)
        .set({ version, updatedAt: sql`now()` })
        .where(query.project(projectId))
        .pipe(Effect.asVoid),
  };
}

export const projectDocumentEditsPostgres = (tx: Db, actor: Member) =>
  Effect.map(postgresInitiativeAuthorisation(tx).scoped(actor), (policy) =>
    editsPostgres(tx, actor, policy),
  );

export function projectDocumentStorePostgres(db: Db): ProjectDocumentStore {
  const withActor = <A, E>(
    tx: Db,
    member: Member,
    work: (edits: ProjectDocumentEdits) => Effect.Effect<A, E>,
  ) =>
    Effect.gen(function* () {
      const actor = yield* postgresInitiativeAuthorisation(tx).currentActor(member);
      return yield* work(yield* projectDocumentEditsPostgres(tx, actor));
    });
  return {
    reads: (member, work) =>
      db.transaction(
        (tx) =>
          Effect.flatMap(postgresInitiativeAuthorisation(tx).scoped(member), (policy) =>
            work(projectDocumentReadsPostgres(tx, member, policy)),
          ),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    transaction: (member, work) =>
      db.transaction((tx) =>
        lockInitiativeWrites(tx, member.organisationId).pipe(
          Effect.andThen(withActor(tx, member, work)),
        ),
      ),
    favouritesTransaction: (member, work) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          // Keep document visibility stable and serialise rank allocation for this list.
          yield* lockOrganisation(tx, member.organisationId, "share");
          yield* tx
            .select({ id: postgres.users.id })
            .from(postgres.users)
            .where(
              and(
                eq(postgres.users.organisationId, member.organisationId),
                eq(postgres.users.id, member.id),
              ),
            )
            .for("no key update");
          const authorisation = postgresInitiativeAuthorisation(tx);
          const actor = yield* authorisation.currentActor(member);
          const policy = yield* authorisation.scoped(actor);
          return yield* work({
            documents: projectDocumentReadsPostgres(tx, actor, policy).documents,
            ...favouriteEdits(actor, (statement) => tx.execute(statement, "objects")),
          });
        }),
      ),
  };
}
