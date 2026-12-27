import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteRawLiteralSearch } from "../../db/literal-search";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { lookupDocumentTypeSqlite } from "../document-types/sqlite";
import {
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import type { InitiativePolicy } from "../initiative-access/policy";
import { readProjectSqlite } from "../../projects";
import { decodeSqliteProject } from "../project-lookup/sqlite";
import { newDocumentHome, projectDocumentVisibility } from "./access";
import type { ProjectDocumentEdits, ProjectDocumentReads, ProjectDocumentStore } from "./contract";
import { type DocumentFields, projectDocumentQueries } from "./query";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();
const documents = sqlite.projectDocuments;
const revisions = sqlite.projectDocumentRevisions;
const links = sqlite.projectDocumentReferences;
const types = sqlite.projectDocumentTypes;
const projects = sqlite.projects;

function visibility(member: Member, policy: InitiativePolicy | null) {
  return projectDocumentVisibility(
    documents,
    sql`json_each(${documents.sourceProjectIds}) as source`,
    sql`source.value`,
    policy,
    () => readableProjectIdsSqlite(member, policy),
  );
}

export function projectDocumentReadsSqlite(
  tx: SqliteTransaction,
  member: Member,
): ProjectDocumentReads {
  const organisation = canonical(member.organisationId);
  const query = projectDocumentQueries(sqlite, organisation);
  const documentRows = <T extends DocumentFields<typeof sqlite>>(fields: T, revision?: number) =>
    tx
      .select({ document: documents, documentType: types, ...fields })
      .from(documents)
      .innerJoin(revisions, query.revisionJoin(revision))
      .leftJoin(types, query.typeJoin);
  return {
    scope: (options) => sqliteInitiativeAuthorisation(tx).scoped(member, options),
    project: (reference) => readProjectSqlite(tx, member, reference),
    listed: (projectId, candidates, policy, search) =>
      documentRows({ title: revisions.title, linkedDocumentId: links.documentId })
        .leftJoin(links, query.linkJoin(canonical(projectId)))
        .where(
          and(
            query.listed(candidates, visibility(member, policy)),
            search ? sqliteRawLiteralSearch(search)(revisions.title) : undefined,
          ),
        ),
    read: (projectId, documentId, policy, revision) =>
      documentRows(
        {
          title: revisions.title,
          content: revisions.content,
          createdAt: revisions.createdAt,
          authorId: revisions.authorId,
        },
        revision,
      )
        .innerJoin(links, query.linkJoin(canonical(projectId)))
        .where(query.read(canonical(documentId), visibility(member, policy)))
        .pipe(Effect.map(([row]) => row)),
    revisions: (projectId, documentId, policy, limit, before) =>
      tx
        .select({
          number: revisions.number,
          title: revisions.title,
          createdAt: revisions.createdAt,
          authorId: revisions.authorId,
          latestRevisionNumber: documents.revisionNumber,
        })
        .from(documents)
        .innerJoin(revisions, query.historyJoin(before))
        .innerJoin(links, query.linkJoin(canonical(projectId)))
        .where(query.read(canonical(documentId), visibility(member, policy)))
        .orderBy(desc(revisions.number))
        .limit(limit),
    recent: (projectId, policy) =>
      documentRows({ title: revisions.title, edited: revisions.createdAt })
        .innerJoin(links, query.linkJoin(canonical(projectId)))
        .where(query.recent(visibility(member, policy)))
        .orderBy(desc(revisions.createdAt), desc(documents.id))
        .limit(10),
  };
}

function editsSqlite(tx: SqliteTransaction, member: Member): ProjectDocumentEdits {
  const organisation = canonical(member.organisationId);
  const query = projectDocumentQueries(sqlite, organisation);
  return {
    scope: () => sqliteInitiativeAuthorisation(tx).scoped(member),
    project: (reference) => readProjectSqlite(tx, member, reference),
    lockProject: (projectId) =>
      tx
        .select()
        .from(projects)
        .where(
          and(eq(projects.organisationId, organisation), eq(projects.id, canonical(projectId))),
        )
        .pipe(
          Effect.flatMap(([row]) => (row ? decodeSqliteProject(row) : Effect.succeed(undefined))),
        ),
    requireProjectWrite: (project) =>
      sqliteInitiativeAuthorisation(tx).requireProjectWrite(member, project),
    documentType: lookupDocumentTypeSqlite(tx),
    createDocument: (input) =>
      Effect.gen(function* () {
        const projectId = canonical(input.projectId);
        const [document] = yield* tx
          .insert(documents)
          .values({
            organisationId: organisation,
            authorId: canonical(input.authorId),
            typeId: input.typeId === undefined ? undefined : canonical(input.typeId),
            ...newDocumentHome(projectId),
          })
          .returning();
        if (!document) return undefined;
        yield* tx.insert(revisions).values({
          organisationId: organisation,
          documentId: document.id,
          number: 1,
          authorId: canonical(input.authorId),
          title: input.title,
          content: input.content,
        });
        yield* tx.insert(links).values({
          organisationId: organisation,
          projectId,
          documentId: document.id,
        });
        return document;
      }),
    lockDocuments: (ids, activeOnly, policy) =>
      tx
        .select({ id: documents.id })
        .from(documents)
        .where(query.locked(ids.map(canonical), activeOnly, visibility(member, policy)))
        .pipe(Effect.map((rows) => rows.length)),
    attachDocuments: (projectId, ids) =>
      tx
        .insert(links)
        .values(
          ids.map((documentId) => ({
            organisationId: organisation,
            projectId: canonical(projectId),
            documentId: canonical(documentId),
          })),
        )
        .onConflictDoNothing()
        .returning({ id: links.documentId })
        .pipe(Effect.map((rows) => rows.length)),
    detachDocuments: (projectId, ids) =>
      tx
        .delete(links)
        .where(
          and(query.linkScope(canonical(projectId)), inArray(links.documentId, ids.map(canonical))),
        )
        .returning({ id: links.documentId })
        .pipe(Effect.map((rows) => rows.length)),
    bumpProject: (projectId, version) =>
      tx
        .update(projects)
        .set({ version, updatedAt: sqlite.epochMilliseconds })
        .where(
          and(eq(projects.organisationId, organisation), eq(projects.id, canonical(projectId))),
        )
        .pipe(Effect.asVoid),
  };
}

export function projectDocumentStoreSqlite(db: SqliteDatabase): ProjectDocumentStore {
  return {
    reads: (member, work) =>
      sqliteReadSnapshot(db.transaction((tx) => work(projectDocumentReadsSqlite(tx, member)))),
    transaction: (member, work) => db.transaction((tx) => work(editsSqlite(tx, member))),
  };
}
