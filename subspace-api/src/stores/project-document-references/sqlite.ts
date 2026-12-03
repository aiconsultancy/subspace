import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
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
import type { ProjectDocumentEdits, ProjectDocumentReads, ProjectDocumentStore } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();
const documents = sqlite.projectDocuments;
const revisions = sqlite.projectDocumentRevisions;
const links = sqlite.projectDocumentReferences;
const types = sqlite.projectDocumentTypes;
const projects = sqlite.projects;

const linkScope = (organisationId: string, projectId: string) =>
  and(eq(links.organisationId, organisationId), eq(links.projectId, projectId));

/** A document is visible when every source project is readable, and it has at least one. */
function sourceScope(tx: SqliteTransaction, member: Member, policy: InitiativePolicy | null) {
  if (!policy) return undefined;
  const readable = readableProjectIdsSqlite(tx, member, policy);
  return sql`
    json_array_length(${documents.sourceProjectIds}) > 0
    and not exists (
      select 1 from json_each(${documents.sourceProjectIds}) as source
      where source.value is null or source.value not in (${readable})
    )
  `;
}

function documentRows<
  T extends Record<
    string,
    | typeof revisions.title
    | typeof revisions.content
    | typeof revisions.createdAt
    | typeof links.documentId
  >,
>(tx: Pick<SqliteDatabase, "select">, fields: T) {
  return tx
    .select({ document: documents, documentType: types, ...fields })
    .from(documents)
    .innerJoin(
      revisions,
      and(
        eq(revisions.organisationId, documents.organisationId),
        eq(revisions.documentId, documents.id),
        eq(revisions.number, documents.revisionNumber),
      ),
    )
    .leftJoin(
      types,
      and(eq(types.organisationId, documents.organisationId), eq(types.id, documents.typeId)),
    );
}

function readsSqlite(tx: SqliteTransaction, member: Member): ProjectDocumentReads {
  const organisation = canonical(member.organisationId);
  return {
    scope: () => sqliteInitiativeAuthorisation(tx).scoped(member),
    project: (reference) => readProjectSqlite(tx, member, reference),
    listed: (projectId, candidates, policy) =>
      documentRows(tx, { title: revisions.title, linkedDocumentId: links.documentId })
        .leftJoin(
          links,
          and(linkScope(organisation, canonical(projectId)), eq(links.documentId, documents.id)),
        )
        .where(
          and(
            eq(documents.organisationId, organisation),
            sourceScope(tx, member, policy),
            candidates ? isNull(documents.archivedAt) : isNotNull(links.documentId),
          ),
        ),
    read: (projectId, documentId, policy) =>
      documentRows(tx, { title: revisions.title, content: revisions.content })
        .innerJoin(
          links,
          and(linkScope(organisation, canonical(projectId)), eq(links.documentId, documents.id)),
        )
        .where(
          and(
            eq(documents.organisationId, organisation),
            eq(documents.id, canonical(documentId)),
            sourceScope(tx, member, policy),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    recent: (projectId, policy) =>
      documentRows(tx, { title: revisions.title, edited: revisions.createdAt })
        .innerJoin(
          links,
          and(linkScope(organisation, canonical(projectId)), eq(links.documentId, documents.id)),
        )
        .where(and(eq(documents.organisationId, organisation), sourceScope(tx, member, policy)))
        .orderBy(desc(revisions.createdAt), desc(documents.id))
        .limit(10),
  };
}

function editsSqlite(tx: SqliteTransaction, member: Member): ProjectDocumentEdits {
  const organisation = canonical(member.organisationId);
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
            sourceProjectIds: [projectId],
          })
          .returning();
        if (!document) return undefined;
        yield* tx.insert(revisions).values({
          organisationId: organisation,
          documentId: document.id,
          number: 1,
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
        .where(
          and(
            eq(documents.organisationId, organisation),
            inArray(documents.id, ids.map(canonical)),
            activeOnly ? isNull(documents.archivedAt) : undefined,
            sourceScope(tx, member, policy),
          ),
        )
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
          and(
            linkScope(organisation, canonical(projectId)),
            inArray(links.documentId, ids.map(canonical)),
          ),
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
      sqliteReadSnapshot(db.transaction((tx) => work(readsSqlite(tx, member)))),
    transaction: (member, work) => db.transaction((tx) => work(editsSqlite(tx, member))),
  };
}
