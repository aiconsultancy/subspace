import { desc, sql, type SQLWrapper } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteRawLiteralSearch } from "../../db/literal-search";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { readProjectSqlite } from "../../projects";
import { lookupDocumentTypeSqlite } from "../document-types/sqlite";
import type { InitiativePolicy } from "../initiative-access/policy";
import {
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import { mentionPeopleSqlite } from "../mention-people/sqlite";
import { projectDocumentVisibility } from "./access";
import type { ProjectDocumentEdits, ProjectDocumentReads, ProjectDocumentStore } from "./contract";
import { documentUses, projectDocumentQueries, type UseRow } from "./query";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

const {
  initiatives,
  projectDocumentReferences: links,
  projectDocumentRevisions: revisions,
  projectDocumentTypes: types,
  projectDocuments: documents,
  projects,
} = sqlite;

const dialect = {
  visibility: projectDocumentVisibility(
    documents,
    sql`select value as project_id from json_each(${documents.sourceProjectIds})`,
    readableProjectIdsSqlite,
  ),
  search: sqliteRawLiteralSearch,
  milliseconds: (time: SQLWrapper) => time,
  folded: (title: SQLWrapper) => sql`lower(${title})`,
};

function projectDocumentReadsSqlite(
  tx: SqliteTransaction,
  member: Member,
  policy: InitiativePolicy | null,
): ProjectDocumentReads {
  const query = projectDocumentQueries(sqlite, dialect, member, policy);
  const authorisation = sqliteInitiativeAuthorisation(tx);
  return {
    actor: member,
    policy,
    project: (reference) => readProjectSqlite(tx, member, reference),
    requireProjectWrite: (project) => authorisation.requireProjectWrite(member, project),
    requireInitiativeWrite: (id) => authorisation.requireInitiativeWrite(member, id),
    documents: (filter, order, limit) => {
      const rows = tx
        .select(query.fields(filter.host))
        .from(documents)
        .innerJoin(revisions, query.currentRevision)
        .leftJoin(types, query.type)
        .leftJoin(projects, query.homeProject)
        .leftJoin(initiatives, query.homeInitiative)
        .where(query.page(filter, order))
        .orderBy(...query.ordering(order));
      return limit === undefined ? rows : rows.limit(limit);
    },
    countDocuments: (filter) =>
      tx
        .select(query.count)
        .from(documents)
        .innerJoin(revisions, query.currentRevision)
        .where(query.matches(filter))
        .pipe(Effect.map(([row]) => row?.count ?? 0)),
    uses: (ids, limit, after) =>
      ids.length
        ? tx
            .all<UseRow>(query.uses(ids, limit, after))
            .pipe(Effect.map((rows) => documentUses(rows, limit)))
        : Effect.succeed(new Map()),
    revisions: (documentId, through, limit) =>
      tx
        .select(query.revisionFields)
        .from(revisions)
        .where(query.revisions(documentId, through))
        .orderBy(desc(revisions.number))
        .limit(limit),
    revision: (documentId, key) =>
      tx
        .select({ ...query.revisionFields, content: revisions.content })
        .from(revisions)
        .where(query.revision(documentId, key))
        .pipe(Effect.map(([row]) => row)),
    revisionIds: (documentId, numbers) =>
      tx
        .select({ id: revisions.id, number: revisions.number })
        .from(revisions)
        .where(query.revisionNumbers(documentId, numbers))
        .pipe(Effect.map((rows) => new Map(rows.map((row) => [row.number, row.id])))),
    people: (ids) => mentionPeopleSqlite(tx, member.organisationId, ids),
  };
}

function editsSqlite(
  tx: SqliteTransaction,
  member: Member,
  policy: InitiativePolicy | null,
): ProjectDocumentEdits {
  const { organisationId } = member;
  const query = projectDocumentQueries(sqlite, dialect, member, policy);
  return {
    ...projectDocumentReadsSqlite(tx, member, policy),
    ownsInitiative: (id) =>
      tx
        .select({ id: initiatives.id })
        .from(initiatives)
        .where(query.ownedInitiative(id))
        .pipe(Effect.map((rows) => rows.length > 0)),
    documentType: lookupDocumentTypeSqlite(tx),
    insertDocument: (values) =>
      tx
        .insert(documents)
        .values({ organisationId, authorId: member.id, ...values })
        .pipe(Effect.asVoid),
    insertRevision: (values) =>
      tx
        .insert(revisions)
        .values({ organisationId, authorId: member.id, ...values })
        .pipe(Effect.asVoid),
    updateDocument: (id, changes) =>
      tx.update(documents).set(changes).where(query.document(id)).pipe(Effect.asVoid),
    attachDocuments: (projectId, ids) =>
      tx
        .insert(links)
        .values(ids.map((documentId) => ({ organisationId, projectId, documentId })))
        .onConflictDoNothing()
        .returning({ id: links.documentId })
        .pipe(Effect.map((rows) => rows.length)),
    detachDocuments: (projectId, ids) =>
      tx
        .delete(links)
        .where(query.links(projectId, ids))
        .returning({ id: links.documentId })
        .pipe(Effect.map((rows) => rows.length)),
    bumpProject: (projectId, version) =>
      tx
        .update(projects)
        .set({ version, updatedAt: sqlite.epochMilliseconds })
        .where(query.project(projectId))
        .pipe(Effect.asVoid),
  };
}

export const projectDocumentEditsSqlite = (tx: SqliteTransaction, actor: Member) =>
  Effect.map(sqliteInitiativeAuthorisation(tx).scoped(actor), (policy) =>
    editsSqlite(tx, actor, policy),
  );

export function projectDocumentStoreSqlite(db: SqliteDatabase): ProjectDocumentStore {
  return {
    reads: (member, work) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          Effect.flatMap(sqliteInitiativeAuthorisation(tx).scoped(member), (policy) =>
            work(projectDocumentReadsSqlite(tx, member, policy)),
          ),
        ),
      ),
    transaction: (member, work) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const actor = yield* sqliteInitiativeAuthorisation(tx).currentActor(member);
          return yield* work(yield* projectDocumentEditsSqlite(tx, actor));
        }),
      ),
  };
}
