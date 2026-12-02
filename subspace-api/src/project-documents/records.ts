import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Database } from "../db";
import type { Member } from "../identity";
import {
  readableProjectIds,
  requireProjectContributor,
  requireProjectWrite,
  scopedInitiativePolicy,
  type InitiativePolicy,
} from "../initiative-policy";
import { lockInitiativeWrites } from "../organisation-lock";
import { Version } from "../initiative-contract";
import { byKey, page } from "../paging";
import { problem } from "../problems";
import { readProject } from "../projects";
import {
  projectDocumentReferences as links,
  projectDocumentRevisions as revisions,
  projectDocumentTypes as types,
  projectDocuments as documents,
  projects,
} from "../schema";
import {
  dateTime,
  dateTimeOrNull,
  Line,
  PageQuery,
  pageOf,
  Paragraph,
  Timestamp,
  Uuid,
} from "../validation";
import { readType, TypeSummary } from "./types";

const Summary = Schema.Struct({
  id: Uuid,
  title: Line(200),
  version: Version,
  revisionNumber: Version,
  archivedAt: Schema.NullOr(Timestamp),
  documentType: Schema.NullOr(TypeSummary),
});
export const ProjectDocument = Schema.Struct({ ...Summary.fields, content: Paragraph(65_536) });
const List = Schema.Struct({
  version: Version,
  canChangeReferences: Schema.Boolean,
  canCreate: Schema.Boolean,
});
export const DocumentList = Schema.Struct({ ...List.fields, ...pageOf(Summary).fields });
const Candidate = Schema.Struct({ ...Summary.fields, alreadyReferenced: Schema.Boolean });
export const CandidateList = Schema.Struct({ ...List.fields, ...pageOf(Candidate).fields });
export const RecentDocuments = Schema.Struct({
  items: Schema.Array(Schema.Struct({ ...Summary.fields, lastEditedAt: Timestamp })),
});
export const ListQuery = Schema.Struct(PageQuery);
export const NewDocument = Schema.Struct({
  title: Summary.fields.title,
  content: ProjectDocument.fields.content,
  version: Version,
  documentTypeId: Schema.optional(Schema.NullOr(Uuid)),
});
export const ChangeReferences = Schema.Struct({
  version: Version,
  documentIds: Schema.Array(Uuid).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(50),
    Schema.makeFilter((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, {
      expected: "distinct IDs",
    }),
  ),
});
export const HostVersion = Schema.Struct({ version: Version });

type Db = (typeof Database)["Service"];
type Project = typeof projects.$inferSelect;
type Type = typeof types.$inferSelect;
type Document = typeof documents.$inferSelect;
type Link = { document: Document; title: string; documentType: Type | null };

const linkScope = (member: Member, project: string) =>
  and(eq(links.organisationId, member.organisationId), eq(links.projectId, project));

const mayWrite = (member: Member, project: Project) =>
  member.role === "admin" || member.id === project.leadId;

function summary({ document, title, documentType }: Link) {
  return {
    id: document.id,
    title,
    revisionNumber: document.revisionNumber,
    version: document.version,
    archivedAt: dateTimeOrNull(document.archivedAt),
    documentType: documentType
      ? {
          id: documentType.id,
          name: documentType.name,
          isActive: documentType.isActive,
        }
      : null,
  };
}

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

export function listProjectDocuments(
  member: Member,
  reference: string,
  query: typeof ListQuery.Type,
  candidates: boolean,
) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const { project } = yield* readProject(db, member, reference);
    const policy = yield* scopedInitiativePolicy(db, member);
    const rows = yield* documentRows(db, {
      title: revisions.title,
      linkedDocumentId: links.documentId,
    })
      .leftJoin(links, and(linkScope(member, project.id), eq(links.documentId, documents.id)))
      .where(
        and(
          eq(documents.organisationId, member.organisationId),
          sourceScope(db, member, policy),
          candidates ? isNull(documents.archivedAt) : isNotNull(links.documentId),
        ),
      );
    const key = (row: Link) => `${row.title.toLowerCase()}:${row.document.id}`;
    const entries = yield* page(
      rows.sort(byKey(key)),
      {
        org: member.organisationId,
        project: project.id,
        candidates,
      },
      key,
      query.limit,
      query.cursor,
    );
    const canContribute = yield* requireProjectContributor(policy, project).pipe(
      Effect.match({ onFailure: () => false, onSuccess: () => true }),
    );
    const canChangeReferences = !project.archivedAt && canContribute && mayWrite(member, project);
    return {
      ...entries,
      items: entries.items.map((row) => ({
        ...summary(row),
        alreadyReferenced: row.linkedDocumentId !== null,
      })),
      version: project.version,
      canChangeReferences,
      canCreate: canChangeReferences,
    };
  });
}

export function getProjectDocument(member: Member, reference: string, document: string) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const { project } = yield* readProject(db, member, reference);
    const policy = yield* scopedInitiativePolicy(db, member);
    const [row] = yield* documentRows(db, {
      title: revisions.title,
      content: revisions.content,
    })
      .innerJoin(links, and(linkScope(member, project.id), eq(links.documentId, documents.id)))
      .where(
        and(
          eq(documents.organisationId, member.organisationId),
          eq(documents.id, document),
          sourceScope(db, member, policy),
        ),
      );
    if (!row) return yield* Effect.fail(problem(404, "Document not found on this project."));
    return { ...summary(row), content: row.content };
  });
}

export function recentProjectDocuments(member: Member, reference: string) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const { project } = yield* readProject(db, member, reference);
    const policy = yield* scopedInitiativePolicy(db, member);
    const rows = yield* documentRows(db, { title: revisions.title, edited: revisions.createdAt })
      .innerJoin(links, and(linkScope(member, project.id), eq(links.documentId, documents.id)))
      .where(
        and(eq(documents.organisationId, member.organisationId), sourceScope(db, member, policy)),
      )
      .orderBy(desc(revisions.createdAt), desc(documents.id))
      .limit(10);
    return { items: rows.map((row) => ({ ...summary(row), lastEditedAt: dateTime(row.edited) })) };
  });
}

function lockedProject(db: Db, member: Member, reference: string, version: number) {
  return Effect.gen(function* () {
    yield* lockInitiativeWrites(db, member.organisationId);
    const { project: named } = yield* readProject(db, member, reference);
    const [project] = yield* db
      .select()
      .from(projects)
      .where(and(eq(projects.organisationId, member.organisationId), eq(projects.id, named.id)))
      .for("update");
    if (!project) return yield* Effect.fail(problem(404, "Project not found."));
    const actor = yield* requireProjectWrite(db, member, project);
    if (!mayWrite(actor, project))
      return yield* Effect.fail(
        problem(403, "Project documents require the project lead or an organisation admin."),
      );
    if (project.archivedAt)
      return yield* Effect.fail(problem(409, "Unarchive the project before changing documents."));
    if (version !== project.version)
      return yield* Effect.fail(problem(409, "The project version is stale.", project.version));
    return project;
  });
}

function bumpProject(db: Db, member: Member, project: Project) {
  const version = project.version + 1;
  return Effect.as(
    db
      .update(projects)
      .set({ version, updatedAt: sql`now()` })
      .where(and(eq(projects.organisationId, member.organisationId), eq(projects.id, project.id))),
    { version },
  );
}

export function createProjectDocument(
  member: Member,
  reference: string,
  input: typeof NewDocument.Type,
) {
  return Effect.flatMap(Database, (db) =>
    db.transaction((tx) =>
      Effect.gen(function* () {
        const project = yield* lockedProject(tx, member, reference, input.version);
        const documentType = input.documentTypeId
          ? yield* readType(tx, member, input.documentTypeId)
          : null;
        const [document] = yield* tx
          .insert(documents)
          .values({
            organisationId: member.organisationId,
            authorId: member.id,
            typeId: documentType?.id,
            sourceProjectIds: [project.id],
          })
          .returning();
        if (!document)
          return yield* Effect.fail(problem(500, "The project document could not be created."));
        yield* tx.insert(revisions).values({
          organisationId: member.organisationId,
          documentId: document.id,
          number: 1,
          title: input.title,
          content: input.content,
        });
        yield* tx.insert(links).values({
          organisationId: member.organisationId,
          projectId: project.id,
          documentId: document.id,
        });
        yield* bumpProject(tx, member, project);
        return {
          ...summary({ document, title: input.title, documentType }),
          content: input.content,
        };
      }),
    ),
  );
}

export function changeReferences(
  member: Member,
  reference: string,
  input: typeof ChangeReferences.Type,
  attach: boolean,
) {
  return Effect.flatMap(Database, (db) =>
    db.transaction((tx) =>
      Effect.gen(function* () {
        const project = yield* lockedProject(tx, member, reference, input.version);
        const ids = input.documentIds.map((id) => id.toLowerCase());
        const policy = yield* scopedInitiativePolicy(tx, member);
        const found = yield* tx
          .select({ id: documents.id })
          .from(documents)
          .where(
            and(
              eq(documents.organisationId, member.organisationId),
              inArray(documents.id, ids),
              sourceScope(tx, member, policy),
              attach ? isNull(documents.archivedAt) : undefined,
            ),
          )
          .for("share");
        if (found.length !== ids.length)
          return yield* Effect.fail(problem(404, "A document was not found."));
        const changed = attach
          ? yield* tx
              .insert(links)
              .values(
                ids.map((documentId) => ({
                  organisationId: member.organisationId,
                  projectId: project.id,
                  documentId,
                })),
              )
              .onConflictDoNothing()
              .returning({ id: links.documentId })
          : yield* tx
              .delete(links)
              .where(and(linkScope(member, project.id), inArray(links.documentId, ids)))
              .returning({ id: links.documentId });
        return changed.length
          ? yield* bumpProject(tx, member, project)
          : { version: project.version };
      }),
    ),
  );
}
