import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import type { Member } from "../../identity";
import { readableProjectIds, type InitiativePolicy } from "../../initiative-policy";
import { lockInitiativeWrites } from "../../organisation-lock";
import { readProject } from "../../projects";
import {
  projectDocumentReferences as links,
  projectDocumentRevisions as revisions,
  projectDocumentTypes as types,
  projectDocuments as documents,
  projects,
} from "../../schema";
import { lookupDocumentTypePostgres } from "../document-types/postgres";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import type { ProjectDocumentEdits, ProjectDocumentReads, ProjectDocumentStore } from "./contract";

type Db = (typeof Database)["Service"];

const linkScope = (organisationId: string, projectId: string) =>
  and(eq(links.organisationId, organisationId), eq(links.projectId, projectId));

/** A document is visible when every source project is readable, and it has at least one. */
function sourceScope(db: Db, member: Member, policy: InitiativePolicy | null) {
  if (!policy) return undefined;
  const readable = readableProjectIds(db, member, policy);
  return sql`
    cardinality(${documents.sourceProjectIds}) > 0
    and not exists (
      select 1 from unnest(${documents.sourceProjectIds}) as source(project_id)
      where source.project_id is null or source.project_id not in (${readable})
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
>(db: Db, fields: T) {
  return db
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

function readsPostgres(db: Db, member: Member): ProjectDocumentReads {
  const organisationId = member.organisationId;
  return {
    scope: () => postgresInitiativeAuthorisation(db).scoped(member),
    project: (reference) => readProject(db, member, reference),
    listed: (projectId, candidates, policy) =>
      documentRows(db, { title: revisions.title, linkedDocumentId: links.documentId })
        .leftJoin(
          links,
          and(linkScope(organisationId, projectId), eq(links.documentId, documents.id)),
        )
        .where(
          and(
            eq(documents.organisationId, organisationId),
            sourceScope(db, member, policy),
            candidates ? isNull(documents.archivedAt) : isNotNull(links.documentId),
          ),
        ),
    read: (projectId, documentId, policy) =>
      documentRows(db, { title: revisions.title, content: revisions.content })
        .innerJoin(
          links,
          and(linkScope(organisationId, projectId), eq(links.documentId, documents.id)),
        )
        .where(
          and(
            eq(documents.organisationId, organisationId),
            eq(documents.id, documentId),
            sourceScope(db, member, policy),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    recent: (projectId, policy) =>
      documentRows(db, { title: revisions.title, edited: revisions.createdAt })
        .innerJoin(
          links,
          and(linkScope(organisationId, projectId), eq(links.documentId, documents.id)),
        )
        .where(and(eq(documents.organisationId, organisationId), sourceScope(db, member, policy)))
        .orderBy(desc(revisions.createdAt), desc(documents.id))
        .limit(10),
  };
}

function editsPostgres(tx: Db, member: Member): ProjectDocumentEdits {
  const organisationId = member.organisationId;
  return {
    scope: () => postgresInitiativeAuthorisation(tx).scoped(member),
    project: (reference) => readProject(tx, member, reference),
    lockProject: (projectId) =>
      tx
        .select()
        .from(projects)
        .where(and(eq(projects.organisationId, organisationId), eq(projects.id, projectId)))
        .for("update")
        .pipe(Effect.map(([row]) => row)),
    requireProjectWrite: (project) =>
      postgresInitiativeAuthorisation(tx).requireProjectWrite(member, project),
    documentType: lookupDocumentTypePostgres(tx),
    createDocument: (input) =>
      Effect.gen(function* () {
        const [document] = yield* tx
          .insert(documents)
          .values({
            organisationId: input.organisationId,
            authorId: input.authorId,
            typeId: input.typeId,
            sourceProjectIds: [input.projectId],
          })
          .returning();
        if (!document) return undefined;
        yield* tx.insert(revisions).values({
          organisationId: input.organisationId,
          documentId: document.id,
          number: 1,
          title: input.title,
          content: input.content,
        });
        yield* tx.insert(links).values({
          organisationId: input.organisationId,
          projectId: input.projectId,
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
            eq(documents.organisationId, organisationId),
            inArray(documents.id, [...ids]),
            activeOnly ? isNull(documents.archivedAt) : undefined,
            sourceScope(tx, member, policy),
          ),
        )
        .for("share")
        .pipe(Effect.map((rows) => rows.length)),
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
        .where(and(linkScope(organisationId, projectId), inArray(links.documentId, [...ids])))
        .returning({ id: links.documentId })
        .pipe(Effect.map((rows) => rows.length)),
    bumpProject: (projectId, version) =>
      tx
        .update(projects)
        .set({ version, updatedAt: sql`now()` })
        .where(and(eq(projects.organisationId, organisationId), eq(projects.id, projectId)))
        .pipe(Effect.asVoid),
  };
}

export function projectDocumentStorePostgres(db: Db): ProjectDocumentStore {
  return {
    reads: (member, work) => work(readsPostgres(db, member)),
    transaction: (member, work) =>
      db.transaction((tx) =>
        Effect.andThen(
          lockInitiativeWrites(tx, member.organisationId),
          work(editsPostgres(tx, member)),
        ),
      ),
  };
}
