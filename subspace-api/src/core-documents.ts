import { Effect } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, type HttpApiBuilder } from "effect/http-api";
import {
  CandidatePage,
  CandidateQuery,
  CoreDocumentList,
  CoreDocumentQuery,
  MoveDocument,
  NewCoreDocument,
  ReferenceChange,
  ReferenceKind,
  ReferencePage,
  ReferenceQuery,
  RestoreRevision,
  SavedDocument,
  SetDocumentParent,
  Uses,
} from "./core-documents/schemas";
import { CurrentMember, type Member } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors as error } from "./problems";
import { ChangeReferences, withStore } from "./project-documents/records";
import {
  EditType,
  listTypes,
  NewType,
  TypeList,
  TypeQuery,
  TypeRow,
  writeType,
} from "./project-documents/types";
import type { ProjectDocumentStore } from "./stores/documents/contract";
import {
  documentUsesWith,
  listDocumentsWith,
  documentReferencesWith,
} from "./stores/documents/documents";
import {
  changeDocumentReferencesWith,
  createDocumentWith,
  moveDocumentWith,
  restoreRevisionWith,
  setDocumentParentWith,
} from "./stores/documents/edits";
import { PageQuery, Ref, Uuid } from "./validation";

const documents = "/documents";
const document = { reference: Ref };
const references = "/document-references/:targetKind/:targetId";
const target = { targetKind: ReferenceKind, targetId: Ref };
const types = "/document-types";

/**
 * The documents of projects and initiatives. Their other routes share a path with issue documents,
 * so they are in the `documents` group (documents.ts).
 */
export const coreDocumentGroup = HttpApiGroup.make("coreDocuments")
  .add(
    HttpApiEndpoint.get("list", documents, {
      query: CoreDocumentQuery,
      success: CoreDocumentList,
      error,
    }),
    HttpApiEndpoint.post("create", documents, {
      payload: NewCoreDocument,
      success: SavedDocument.pipe(HttpApiSchema.status(201)),
      error,
    }),
    HttpApiEndpoint.post(
      "restoreRevision",
      `${documents}/:reference/revisions/:revisionId/restore`,
      {
        params: { ...document, revisionId: Uuid },
        payload: RestoreRevision,
        success: SavedDocument,
        error,
      },
    ),
    HttpApiEndpoint.put("move", `${documents}/:reference/home`, {
      params: document,
      payload: MoveDocument,
      success: SavedDocument,
      error,
    }),
    HttpApiEndpoint.put("setParent", `${documents}/:reference/parent`, {
      params: document,
      payload: SetDocumentParent,
      success: SavedDocument,
      error,
    }),
    HttpApiEndpoint.get("uses", `${documents}/:reference/references`, {
      params: document,
      query: PageQuery,
      success: Uses,
      error,
    }),
    HttpApiEndpoint.get("references", references, {
      params: target,
      query: ReferenceQuery,
      success: ReferencePage,
      error,
    }),
    HttpApiEndpoint.get("candidates", `${references}/candidates`, {
      params: target,
      query: CandidateQuery,
      success: CandidatePage,
      error,
    }),
    HttpApiEndpoint.post("addReferences", `${references}/add`, {
      params: target,
      payload: ChangeReferences,
      success: ReferenceChange,
      error,
    }),
    HttpApiEndpoint.post("removeReferences", `${references}/remove`, {
      params: target,
      payload: ChangeReferences,
      success: ReferenceChange,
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

const run = <A, E, R>(
  use: (store: ProjectDocumentStore, member: Member) => Effect.Effect<A, E, R>,
) => handleDb(Effect.flatMap(CurrentMember, (member) => withStore((store) => use(store, member))));

export const coreDocumentHandlers = (
  handles: HttpApiBuilder.Handlers.FromGroup<typeof coreDocumentGroup>,
) =>
  handles
    .handle("list", ({ query }) => run((store, member) => listDocumentsWith(store, member, query)))
    .handle("create", ({ payload }) =>
      run((store, member) => createDocumentWith(store, member, payload)),
    )
    .handle("restoreRevision", ({ params, payload }) =>
      run((store, member) =>
        restoreRevisionWith(store, member, params.reference, params.revisionId, payload),
      ),
    )
    .handle("move", ({ params, payload }) =>
      run((store, member) => moveDocumentWith(store, member, params.reference, payload)),
    )
    .handle("setParent", ({ params, payload }) =>
      run((store, member) => setDocumentParentWith(store, member, params.reference, payload)),
    )
    .handle("uses", ({ params, query }) =>
      run((store, member) => documentUsesWith(store, member, params.reference, query)),
    )
    .handle("references", ({ params, query }) =>
      run((store, member) =>
        documentReferencesWith(store, member, params.targetKind, params.targetId, query, false),
      ),
    )
    .handle("candidates", ({ params, query }) =>
      run((store, member) =>
        documentReferencesWith(store, member, params.targetKind, params.targetId, query, true),
      ),
    )
    .handle("addReferences", ({ params, payload }) =>
      run((store, member) =>
        changeDocumentReferencesWith(
          store,
          member,
          params.targetKind,
          params.targetId,
          payload,
          true,
        ),
      ),
    )
    .handle("removeReferences", ({ params, payload }) =>
      run((store, member) =>
        changeDocumentReferencesWith(
          store,
          member,
          params.targetKind,
          params.targetId,
          payload,
          false,
        ),
      ),
    )
    .handle("types", ({ query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          listTypes(member, { ...query, limit: query.limit ?? 25 }),
        ),
      ),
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
