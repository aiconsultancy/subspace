import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { postgresLiteralSearch } from "../../db/literal-search";
import type { Database } from "../../db";
import type * as postgres from "../../schema";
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
import { type DocumentFields, projectDocumentQueries } from "./query";

type Db = (typeof Database)["Service"];

const tables = {
  projectDocuments: documents,
  projectDocumentRevisions: revisions,
  projectDocumentTypes: types,
  projectDocumentReferences: links,
};

/** A document is visible when every source project is readable, and it has at least one. */
function sourceScope(member: Member, policy: InitiativePolicy | null) {
  if (!policy) return undefined;
  const readable = readableProjectIds(member, policy);
  return sql`
    cardinality(${documents.sourceProjectIds}) > 0
    and not exists (
      select 1 from unnest(${documents.sourceProjectIds}) as source(project_id)
      where source.project_id is null or source.project_id not in (${readable})
    )
  `;
}

export function projectDocumentReadsPostgres(db: Db, member: Member): ProjectDocumentReads {
  const organisationId = member.organisationId;
  const query = projectDocumentQueries(tables, organisationId);
  const documentRows = <T extends DocumentFields<typeof postgres>>(fields: T, revision?: number) =>
    db
      .select({ document: documents, documentType: types, ...fields })
      .from(documents)
      .innerJoin(revisions, query.revisionJoin(revision))
      .leftJoin(types, query.typeJoin);
  return {
    scope: () => postgresInitiativeAuthorisation(db).scoped(member),
    project: (reference) => readProject(db, member, reference),
    listed: (projectId, candidates, policy, search) =>
      documentRows({ title: revisions.title, linkedDocumentId: links.documentId })
        .leftJoin(links, query.linkJoin(projectId))
        .where(
          and(
            query.listed(candidates, sourceScope(member, policy)),
            search ? postgresLiteralSearch(search)(revisions.title) : undefined,
          ),
        ),
    read: (projectId, documentId, policy, revision) =>
      documentRows(
        {
          title: revisions.title,
          content: revisions.content,
          createdAt: revisions.createdAt,
          authorId: query.revisionAuthor,
        },
        revision,
      )
        .innerJoin(links, query.linkJoin(projectId))
        .where(query.read(documentId, sourceScope(member, policy)))
        .pipe(Effect.map(([row]) => row)),
    revisions: (projectId, documentId, policy, limit, before) =>
      db
        .select({
          number: revisions.number,
          title: revisions.title,
          createdAt: revisions.createdAt,
          authorId: query.revisionAuthor,
          latestRevisionNumber: documents.revisionNumber,
        })
        .from(documents)
        .innerJoin(revisions, query.historyJoin(before))
        .innerJoin(links, query.linkJoin(projectId))
        .where(query.read(documentId, sourceScope(member, policy)))
        .orderBy(desc(revisions.number))
        .limit(limit),
    recent: (projectId, policy) =>
      documentRows({ title: revisions.title, edited: revisions.createdAt })
        .innerJoin(links, query.linkJoin(projectId))
        .where(query.recent(sourceScope(member, policy)))
        .orderBy(desc(revisions.createdAt), desc(documents.id))
        .limit(10),
  };
}

function editsPostgres(tx: Db, member: Member): ProjectDocumentEdits {
  const organisationId = member.organisationId;
  const query = projectDocumentQueries(tables, organisationId);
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
          authorId: input.authorId,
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
        .where(query.locked(ids, activeOnly, sourceScope(member, policy)))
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
        .where(and(query.linkScope(projectId), inArray(links.documentId, [...ids])))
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
    reads: (member, work) => work(projectDocumentReadsPostgres(db, member)),
    transaction: (member, work) =>
      db.transaction((tx) =>
        Effect.andThen(
          lockInitiativeWrites(tx, member.organisationId),
          work(editsPostgres(tx, member)),
        ),
      ),
  };
}
