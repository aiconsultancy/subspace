import { Effect, Schema } from "effect";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  OpenApi,
  type HttpApiBuilder,
} from "effect/http-api";
import {
  CandidatePage,
  CandidateQuery,
  CoreDocumentList,
  CoreDocumentSearchList,
  CoreDocumentQuery,
  MoveDocument,
  NewCoreDocument,
  ReferenceChange,
  ReferenceKind,
  ReferencePage,
  ReferenceQuery,
  RestoreRevision,
  SaveDocument,
  SavedDocument,
  SetDocumentParent,
  SetFavourite,
  Uses,
} from "./core-documents/schemas";
import {
  NewTemplate,
  Template,
  TemplateList,
  TemplateQuery,
} from "./core-documents/template-schemas";
import { optionalRequestBody } from "./crew";
import { CurrentMember } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors as error } from "./problems";
import { ChangeReferences, runDocumentRequest as run } from "./project-documents/records";
import {
  EditType,
  listTypes,
  NewType,
  TypeList,
  TypeQuery,
  TypeRow,
  writeType,
} from "./project-documents/types";
import {
  documentUsesWith,
  listDocumentsWith,
  listFavouritesWith,
  documentReferencesWith,
} from "./stores/documents/documents";
import {
  changeDocumentReferencesWith,
  createDocumentWith,
  moveDocumentWith,
  restoreRevisionWith,
  setDocumentParentWith,
} from "./stores/documents/edits";
import { removeFavouriteWith, setFavouriteWith } from "./stores/documents/favourites";
import {
  archiveTemplateWith,
  createTemplateWith,
  editTemplateWith,
  listTemplatesWith,
  readTemplateWith,
} from "./stores/documents/templates";
import { PageQuery, Ref, Uuid } from "./validation";

const documents = "/documents";
const document = { reference: Ref };
const references = "/document-references/:targetKind/:targetId";
const target = { targetKind: ReferenceKind, targetId: Ref };
const types = "/document-types";
const templates = "/document-templates";
const template = { templateId: Uuid };
const favourites = "/me/document-favourites";
const favourite = { documentId: Uuid };

/**
 * The documents of projects and initiatives. Their other routes share a path with issue documents,
 * so they are in the `documents` group (documents.ts).
 */
export const coreDocumentGroup = HttpApiGroup.make("coreDocuments")
  .add(
    HttpApiEndpoint.get("list", documents, {
      query: CoreDocumentQuery,
      success: CoreDocumentSearchList,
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
    HttpApiEndpoint.get("templates", templates, {
      query: TemplateQuery,
      success: TemplateList,
      error,
    }),
    HttpApiEndpoint.get("template", `${templates}/:templateId`, {
      params: template,
      success: Template,
      error,
    }),
    HttpApiEndpoint.post("createTemplate", templates, {
      payload: NewTemplate,
      success: Template.pipe(HttpApiSchema.status(201)),
      error,
    }),
    HttpApiEndpoint.put("editTemplate", `${templates}/:templateId`, {
      params: template,
      payload: SaveDocument,
      success: Template,
      error,
    }),
    HttpApiEndpoint.post("archiveTemplate", `${templates}/:templateId/archive`, {
      params: template,
      success: Template,
      error,
    }),
    HttpApiEndpoint.post("unarchiveTemplate", `${templates}/:templateId/unarchive`, {
      params: template,
      success: Template,
      error,
    }),
    HttpApiEndpoint.get("favourites", favourites, {
      query: PageQuery,
      success: CoreDocumentList,
      error,
    }),
    HttpApiEndpoint.put("setFavourite", `${favourites}/:documentId`, {
      params: favourite,
      // Keep the empty body as undefined when decoding the JSON payload.
      disableCodecs: true,
      payload: [SetFavourite, Schema.Undefined.pipe(Schema.decodeTo(Schema.Void))],
      success: HttpApiSchema.NoContent,
      error,
    })
      .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
      .annotate(OpenApi.Transform, optionalRequestBody),
    HttpApiEndpoint.delete("removeFavourite", `${favourites}/:documentId`, {
      params: favourite,
      success: HttpApiSchema.NoContent,
      error,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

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
    )
    .handle("templates", ({ query }) =>
      run((store, member) => listTemplatesWith(store, member, query)),
    )
    .handle("template", ({ params }) =>
      run((store, member) => readTemplateWith(store, member, params.templateId)),
    )
    .handle("createTemplate", ({ payload }) =>
      run((store, member) => createTemplateWith(store, member, payload)),
    )
    .handle("editTemplate", ({ params, payload }) =>
      run((store, member) => editTemplateWith(store, member, params.templateId, payload)),
    )
    .handle("archiveTemplate", ({ params }) =>
      run((store, member) => archiveTemplateWith(store, member, params.templateId, true)),
    )
    .handle("unarchiveTemplate", ({ params }) =>
      run((store, member) => archiveTemplateWith(store, member, params.templateId, false)),
    )
    .handle("favourites", ({ query }) =>
      run((store, member) => listFavouritesWith(store, member, query)),
    )
    .handle("setFavourite", ({ params, payload }) =>
      run((store, member) => setFavouriteWith(store, member, params.documentId, payload?.position)),
    )
    .handle("removeFavourite", ({ params }) =>
      run((store, member) => removeFavouriteWith(store, member, params.documentId)),
    );
