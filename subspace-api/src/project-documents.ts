import { Effect } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, type HttpApiBuilder } from "effect/http-api";
import { Version } from "./initiative-contract";
import { CurrentMember } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import {
  CandidateList,
  ChangeReferences,
  changeReferences,
  createProjectDocument,
  DocumentList,
  getProjectDocument,
  HostVersion,
  listProjectDocuments,
  ListQuery,
  NewDocument,
  ProjectDocument,
  projectRevisions,
  ProjectRevision,
  RevisionList,
  RecentDocuments,
  recentProjectDocuments,
} from "./project-documents/records";
import {
  EditType,
  listTypes,
  NewType,
  TypeList,
  TypeQuery,
  TypeRow,
  writeType,
} from "./project-documents/types";
import { PageQuery, Ref, Uuid } from "./validation";

const params = { project: Ref };
const base = "/projects/:project/documents";
const documentParams = { ...params, documentId: Uuid };
const types = "/project-document-types";
const error = endpointErrors;
export const projectDocumentGroup = HttpApiGroup.make("projectDocuments")
  .add(
    HttpApiEndpoint.get("list", base, { params, query: ListQuery, success: DocumentList, error }),
    HttpApiEndpoint.get("recent", `${base}/recent`, { params, success: RecentDocuments, error }),
    HttpApiEndpoint.get("candidates", `${base}/candidates`, {
      params,
      query: ListQuery,
      success: CandidateList,
      error,
    }),
    HttpApiEndpoint.get("read", `${base}/:documentId`, {
      params: documentParams,
      success: ProjectDocument,
      error,
    }),
    HttpApiEndpoint.get("revisions", `${base}/:documentId/revisions`, {
      params: documentParams,
      query: PageQuery,
      success: RevisionList,
      error,
    }),
    HttpApiEndpoint.get("revision", `${base}/:documentId/revisions/:number`, {
      params: { ...documentParams, number: Version },
      success: ProjectRevision,
      error,
    }),
    HttpApiEndpoint.post("create", base, {
      params,
      payload: NewDocument,
      success: ProjectDocument.pipe(HttpApiSchema.status(201)),
      error,
    }),
    HttpApiEndpoint.post("attach", `${base}/attach`, {
      params,
      payload: ChangeReferences,
      success: HostVersion,
      error,
    }),
    HttpApiEndpoint.post("detach", `${base}/detach`, {
      params,
      payload: ChangeReferences,
      success: HostVersion,
      error,
    }),
    HttpApiEndpoint.get("types", types, { query: TypeQuery, success: TypeList, error }),
    HttpApiEndpoint.post("createType", types, {
      payload: NewType,
      success: TypeRow.pipe(HttpApiSchema.status(201)),
      error,
    }),
    HttpApiEndpoint.put("editType", `${types}/:typeId`, {
      params: { typeId: Uuid },
      payload: EditType,
      success: TypeRow,
      error,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const projectDocumentHandlers = (
  handles: HttpApiBuilder.Handlers.FromGroup<typeof projectDocumentGroup>,
) =>
  handles
    .handle("recent", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => recentProjectDocuments(member, params.project)),
      ),
    )
    .handle("list", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          listProjectDocuments(member, params.project, query, false),
        ),
      ),
    )
    .handle("candidates", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          listProjectDocuments(member, params.project, query, true),
        ),
      ),
    )
    .handle("read", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          getProjectDocument(member, params.project, params.documentId),
        ),
      ),
    )
    .handle("revisions", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          projectRevisions(member, params.project, params.documentId, query),
        ),
      ),
    )
    .handle("revision", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          getProjectDocument(member, params.project, params.documentId, params.number),
        ),
      ),
    )
    .handle("create", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          createProjectDocument(member, params.project, payload),
        ),
      ),
    )
    .handle("attach", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeReferences(member, params.project, payload, true),
        ),
      ),
    )
    .handle("detach", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeReferences(member, params.project, payload, false),
        ),
      ),
    )
    .handle("types", ({ query }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => listTypes(member, query))),
    )
    .handle("createType", ({ payload }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => writeType(member, payload))),
    )
    .handle("editType", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          writeType(member, { id: params.typeId, input: payload }),
        ),
      ),
    );
