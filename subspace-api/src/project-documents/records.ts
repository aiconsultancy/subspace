import { Effect, Schema } from "effect";
import { onBackend } from "../db/selected";
import { CurrentMember, type Member } from "../identity";
import { Version } from "../initiative-contract";
import { handleDb } from "../middleware";
import {
  changeReferencesWith,
  createProjectDocumentWith,
  listProjectDocumentsWith,
  readProjectDocumentWith,
  projectRevisionsWith,
  recentProjectDocumentsWith,
} from "../stores/documents/policy";
import type { ProjectDocumentStore } from "../stores/documents/contract";
import { projectDocumentStorePostgres } from "../stores/documents/postgres";
import { projectDocumentStoreSqlite } from "../stores/documents/sqlite";
import { DocumentContent, Line, PageQuery, pageOf, Timestamp, Uuid } from "../validation";
import { TypeSummary } from "./types";

const Summary = Schema.Struct({
  id: Uuid,
  title: Line(200),
  version: Version,
  revisionNumber: Version,
  archivedAt: Schema.NullOr(Timestamp),
  documentType: Schema.NullOr(TypeSummary),
});
export const ProjectDocument = Schema.Struct({ ...Summary.fields, content: DocumentContent });
const revisionFields = {
  createdAt: Timestamp,
  authorUserId: Schema.NullOr(Uuid),
  latestRevisionNumber: Version,
};
export const RevisionList = pageOf(
  Schema.Struct({
    number: Version,
    title: Summary.fields.title,
    ...revisionFields,
  }),
);
export const ProjectRevision = Schema.Struct({ ...ProjectDocument.fields, ...revisionFields });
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
export const ListQuery = Schema.Struct({ ...PageQuery, q: Schema.optional(Line(200)) });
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

export const withStore = <A, E, R>(use: (store: ProjectDocumentStore) => Effect.Effect<A, E, R>) =>
  onBackend({
    postgres: (db) => use(projectDocumentStorePostgres(db)),
    sqlite: (activity) => use(projectDocumentStoreSqlite(activity)),
  });

/** Answers one request of the signed-in member from the store. */
export const runDocumentRequest = <A, E, R>(
  use: (store: ProjectDocumentStore, member: Member) => Effect.Effect<A, E, R>,
) => handleDb(Effect.flatMap(CurrentMember, (member) => withStore((store) => use(store, member))));

export function listProjectDocuments(
  member: Member,
  reference: string,
  query: typeof ListQuery.Type,
  candidates: boolean,
) {
  return withStore((store) =>
    listProjectDocumentsWith(store, member, reference, query, candidates),
  );
}

export function getProjectDocument(
  member: Member,
  reference: string,
  document: string,
  revision?: number,
) {
  return withStore((store) =>
    readProjectDocumentWith(store, member, reference, document, revision),
  );
}

export function projectRevisions(
  member: Member,
  reference: string,
  document: string,
  query: { limit?: number; cursor?: string },
) {
  return withStore((store) => projectRevisionsWith(store, member, reference, document, query));
}

export function recentProjectDocuments(member: Member, reference: string) {
  return withStore((store) => recentProjectDocumentsWith(store, member, reference));
}

export function createProjectDocument(
  member: Member,
  reference: string,
  input: typeof NewDocument.Type,
) {
  return withStore((store) => createProjectDocumentWith(store, member, reference, input));
}

export function changeReferences(
  member: Member,
  reference: string,
  input: typeof ChangeReferences.Type,
  attach: boolean,
) {
  return withStore((store) => changeReferencesWith(store, member, reference, input, attach));
}
