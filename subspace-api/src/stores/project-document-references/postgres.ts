import { desc, sql, type SQLWrapper } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import { postgresLiteralSearch } from "../../db/literal-search";
import type { Member } from "../../identity";
import { readableProjectIds } from "../../initiative-policy";
import { mentionPeople } from "../../mentions";
import { lockInitiativeWrites } from "../../organisation-lock";
import { readProject } from "../../projects";
import * as postgres from "../../schema";
import { lookupDocumentTypePostgres } from "../document-types/postgres";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import { projectDocumentVisibility } from "./access";
import type { ProjectDocumentEdits, ProjectDocumentReads, ProjectDocumentStore } from "./contract";
import { documentUses, projectDocumentQueries, type UseRow } from "./query";

type Db = (typeof Database)["Service"];

const {
  initiatives,
  projectDocumentReferences: links,
  projectDocumentRevisions: revisions,
  projectDocumentTypes: types,
  projectDocuments: documents,
  projects,
} = postgres;

const dialect = {
  visibility: projectDocumentVisibility(
    documents,
    sql`select project_id from unnest(${documents.sourceProjectIds}) as legacy(project_id)`,
    readableProjectIds,
  ),
  search: postgresLiteralSearch,
  milliseconds: (time: SQLWrapper) => sql`date_trunc('milliseconds', ${time})`,
  folded: (title: SQLWrapper) => sql`lower(${title} collate "C")`,
};

function projectDocumentReadsPostgres(db: Db, member: Member): ProjectDocumentReads {
  const query = projectDocumentQueries(postgres, dialect, member);
  const authorisation = postgresInitiativeAuthorisation(db);
  return {
    actor: member,
    scope: () => authorisation.scoped(member),
    project: (reference) => readProject(db, member, reference),
    requireProjectWrite: (project) => authorisation.requireProjectWrite(member, project),
    requireInitiativeWrite: (id) => authorisation.requireInitiativeWrite(member, id),
    documents: (filter, order, limit) => {
      const rows = db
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
      db
        .select(query.count)
        .from(documents)
        .innerJoin(revisions, query.currentRevision)
        .where(query.matches(filter))
        .pipe(Effect.map(([row]) => row?.count ?? 0)),
    uses: (ids, policy, limit, after) =>
      ids.length
        ? db
            .execute<UseRow>(query.uses(ids, policy, limit, after), "objects")
            .pipe(Effect.map((rows) => documentUses(rows, limit)))
        : Effect.succeed(new Map()),
    revisions: (documentId, through, limit) =>
      db
        .select(query.revisionFields)
        .from(revisions)
        .where(query.revisions(documentId, through))
        .orderBy(desc(revisions.number))
        .limit(limit),
    revision: (documentId, key) =>
      db
        .select({ ...query.revisionFields, content: revisions.content })
        .from(revisions)
        .where(query.revision(documentId, key))
        .pipe(Effect.map(([row]) => row)),
    revisionIds: (documentId, numbers) =>
      db
        .select({ id: revisions.id, number: revisions.number })
        .from(revisions)
        .where(query.revisionNumbers(documentId, numbers))
        .pipe(Effect.map((rows) => new Map(rows.map((row) => [row.number, row.id])))),
    people: (ids) => mentionPeople(db, member, [...ids]),
  };
}

export function projectDocumentEditsPostgres(tx: Db, member: Member): ProjectDocumentEdits {
  const { organisationId } = member;
  const query = projectDocumentQueries(postgres, dialect, member);
  return {
    ...projectDocumentReadsPostgres(tx, member),
    ownsInitiative: (id) =>
      tx
        .select({ id: initiatives.id })
        .from(initiatives)
        .where(query.ownedInitiative(id))
        .pipe(Effect.map((rows) => rows.length > 0)),
    documentType: lookupDocumentTypePostgres(tx),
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
        .set({ version, updatedAt: sql`now()` })
        .where(query.project(projectId))
        .pipe(Effect.asVoid),
  };
}

export function projectDocumentStorePostgres(db: Db): ProjectDocumentStore {
  return {
    reads: (member, work) =>
      db.transaction((tx) => work(projectDocumentReadsPostgres(tx, member)), {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      }),
    transaction: (member, work) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          yield* lockInitiativeWrites(tx, member.organisationId);
          const actor = yield* postgresInitiativeAuthorisation(tx).currentActor(member);
          return yield* work(projectDocumentEditsPostgres(tx, actor));
        }),
      ),
  };
}
