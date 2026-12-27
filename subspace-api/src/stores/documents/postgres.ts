import { issueEditsPostgres } from "../issue-edits/postgres";
import { readableIssue } from "../issue-scope/policy";
import { issueScopeReadsPostgres } from "../issue-scope/postgres";
import { changeLinkRows } from "./links";
import { desc, sql, type SQLWrapper } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import { postgresLiteralSearch } from "../../db/literal-search";
import type { Member } from "../../identity";
import { mentionPeople } from "../../mentions";
import { lockInitiativeWrites } from "../../organisation-lock";
import { readProject } from "../../projects";
import * as postgres from "../../schema";
import { lookupDocumentTypePostgres } from "../document-types/postgres";
import type { InitiativePolicy } from "../initiative-access/policy";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import { documentVisibility } from "./access";
import type {
  DocumentInserts,
  ProjectDocumentEdits,
  ProjectDocumentReads,
  ProjectDocumentStore,
} from "./contract";
import { currentDocumentRevision, projectDocumentQueries } from "./query";
import { documentUses, documentUsesQuery, type UseRow } from "./uses";

type Db = (typeof Database)["Service"];

const {
  initiatives,
  documentRevisions: revisions,
  projectDocumentTypes: types,
  documents,
  projects,
} = postgres;

const dialect = {
  visibility: documentVisibility.postgres,
  search: postgresLiteralSearch,
  milliseconds: (time: SQLWrapper) => sql`date_trunc('milliseconds', ${time})`,
  folded: (title: SQLWrapper) => sql`lower(${title} collate "C")`,
};

function projectDocumentReadsPostgres(
  db: Db,
  member: Member,
  policy: InitiativePolicy | null,
): ProjectDocumentReads {
  // Probe the revision key for each core document. A hash join can scan every issue revision.
  const current = db
    .select({
      title: revisions.title,
      content: revisions.content,
      createdAt: revisions.createdAt,
      authorId: revisions.authorId,
    })
    .from(revisions)
    .where(currentDocumentRevision(postgres))
    .limit(1)
    .as("current_revision");
  const query = projectDocumentQueries(postgres, dialect, member, policy, current);
  const authorisation = postgresInitiativeAuthorisation(db);
  return {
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
        .innerJoinLateral(current, sql`true`)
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
        .innerJoinLateral(current, sql`true`)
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

export function documentInsertsPostgres(tx: Db, member: Member): DocumentInserts {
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
  };
}

function editsPostgres(
  tx: Db,
  member: Member,
  policy: InitiativePolicy | null,
): ProjectDocumentEdits {
  const { organisationId } = member;
  const query = projectDocumentQueries(postgres, dialect, member, policy);
  return {
    ...projectDocumentReadsPostgres(tx, member, policy),
    ownsInitiative: (id) =>
      tx
        .select({ id: initiatives.id })
        .from(initiatives)
        .where(query.ownedInitiative(id))
        .pipe(Effect.map((rows) => rows.length > 0)),
    documentType: lookupDocumentTypePostgres(tx),
    ...documentInsertsPostgres(tx, member),
    updateDocument: (id, changes) =>
      tx.update(documents).set(changes).where(query.document(id)).pipe(Effect.asVoid),
    changeLinks: (target, ids, attach) =>
      tx
        .execute(changeLinkRows(postgres, organisationId, target, ids, attach), "objects")
        .pipe(Effect.map((rows) => rows.length)),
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
        Effect.gen(function* () {
          yield* lockInitiativeWrites(tx, member.organisationId);
          const actor = yield* postgresInitiativeAuthorisation(tx).currentActor(member);
          return yield* work(yield* projectDocumentEditsPostgres(tx, actor));
        }),
      ),
  };
}
