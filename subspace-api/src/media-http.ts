import { Effect, Schema } from "effect";
import { Multipart } from "effect/http";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";
import { optionalRequestBody, relayPayload, RelayedCrew, withCrew } from "./crew";
import { CurrentMember } from "./identity";
import {
  addFile,
  addImage,
  chatBytes,
  chatUpload,
  createChatUpload,
  deleteChat,
  deleteMedia,
  issueBytes,
  listFiles,
  listImages,
  listRemovedFiles,
  restoreFile,
} from "./media";
import {
  addProjectAttachment,
  deleteProjectAttachment,
  listProjectAttachments,
  projectAttachment,
  projectAttachmentBytes,
} from "./project-media";
import {
  Attachment,
  ChatUpload,
  ChatUploadId,
  ChatUploadInput,
  Image,
  mediaBody,
  ProjectAttachment,
  ProjectAttachmentQuery,
} from "./media-contract";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import { ReferenceCards, resolveReferences, ResolveInput } from "./references";
import { pageOf, PageQuery, Ref, Uuid } from "./validation";

const chatParams = { reference: ChatUploadId };
const issueParams = { reference: Ref };
const mediaParams = { id: Uuid };
const projectParams = { reference: Ref };
const projectAttachmentParams = { ...projectParams, attachment: Ref };
const uploadFields = Schema.Struct({
  file: Multipart.SingleFileSchema,
  relayedCrewName: Schema.optionalKey(RelayedCrew.fields.name),
  relayedCrewModel: Schema.optionalKey(RelayedCrew.fields.model),
}).check(
  Schema.makeFilter(
    ({ relayedCrewName, relayedCrewModel }) =>
      (relayedCrewName === undefined) === (relayedCrewModel === undefined),
    { expected: "Send the crew name and model together." },
  ),
);
export const imageFile = uploadFields.pipe(
  HttpApiSchema.asMultipart({ maxParts: 3, maxFileSize: "10 MiB" }),
);
const attachmentFile = uploadFields.pipe(
  HttpApiSchema.asMultipart({ maxParts: 3, maxFileSize: 10_000_000 }),
);

const actor = (crew?: typeof RelayedCrew.Type | null) =>
  Effect.flatMap(CurrentMember, (member) => withCrew(member, crew));
const uploader = ({ relayedCrewName: name, relayedCrewModel: model }: typeof uploadFields.Type) =>
  actor(name && model ? { name, model } : null);

export const mediaGroup = HttpApiGroup.make("media")
  .add(
    HttpApiEndpoint.post("createUpload", "/chat/uploads", {
      payload: ChatUploadInput,
      success: ChatUpload.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("readUpload", "/chat/uploads/:reference", {
      params: chatParams,
      success: ChatUpload,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("uploadBytes", "/chat/uploads/:reference/content", {
      params: chatParams,
      success: mediaBody,
      error: endpointErrors,
    }),
    HttpApiEndpoint.delete("deleteChat", "/chat/uploads/:reference", {
      params: chatParams,
      success: Schema.Boolean,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("resolve", "/resolve", {
      payload: ResolveInput,
      success: ReferenceCards,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("images", "/issues/:reference/images", {
      params: issueParams,
      query: PageQuery,
      success: pageOf(Image),
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("uploadImage", "/issues/:reference/images", {
      params: issueParams,
      payload: imageFile,
      success: Image.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("attachments", "/issues/:reference/attachments", {
      params: issueParams,
      query: PageQuery,
      success: pageOf(Attachment),
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("uploadFile", "/issues/:reference/attachments", {
      params: issueParams,
      payload: attachmentFile,
      success: Attachment.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("removedAttachments", "/issues/:reference/attachments/removed", {
      params: issueParams,
      query: PageQuery,
      success: pageOf(Attachment),
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("restoreAttachment", "/issues/:reference/attachments/:id/restore", {
      params: { ...issueParams, ...mediaParams },
      payload: relayPayload,
      success: Schema.Boolean,
      error: endpointErrors,
    }).annotate(OpenApi.Transform, optionalRequestBody),
    HttpApiEndpoint.get("imageBytes", "/issues/media/:id", {
      params: mediaParams,
      success: mediaBody,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("fileBytes", "/issues/attachments/:id", {
      params: mediaParams,
      success: mediaBody,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("deleteImage", "/issues/media/:id/delete", {
      params: mediaParams,
      payload: relayPayload,
      success: Schema.Boolean,
      error: endpointErrors,
    }).annotate(OpenApi.Transform, optionalRequestBody),
    HttpApiEndpoint.delete("deleteFile", "/issues/attachments/:id", {
      params: mediaParams,
      payload: relayPayload,
      success: Schema.Boolean,
      error: endpointErrors,
    }).annotate(OpenApi.Transform, optionalRequestBody),
    HttpApiEndpoint.post("removeFile", "/issues/attachments/:id/remove", {
      params: mediaParams,
      payload: relayPayload,
      success: Schema.Boolean,
      error: endpointErrors,
    }).annotate(OpenApi.Transform, optionalRequestBody),
    HttpApiEndpoint.get("projectAttachments", "/projects/:reference/attachments", {
      params: projectParams,
      query: ProjectAttachmentQuery,
      success: pageOf(ProjectAttachment),
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("uploadProjectAttachment", "/projects/:reference/attachments", {
      params: projectParams,
      payload: attachmentFile,
      success: ProjectAttachment.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("projectAttachment", "/projects/:reference/attachments/:attachment", {
      params: projectAttachmentParams,
      success: ProjectAttachment,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get(
      "projectAttachmentBytes",
      "/projects/:reference/attachments/:attachment/content",
      { params: projectAttachmentParams, success: mediaBody, error: endpointErrors },
    ),
    HttpApiEndpoint.delete(
      "deleteProjectAttachment",
      "/projects/:reference/attachments/:attachment",
      {
        params: projectAttachmentParams,
        payload: relayPayload,
        success: Schema.Boolean,
        error: endpointErrors,
      },
    ).annotate(OpenApi.Transform, optionalRequestBody),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const mediaHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof mediaGroup>,
) =>
  handlers
    .handle("createUpload", ({ payload }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => createChatUpload(member, payload))),
    )
    .handle("readUpload", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => chatUpload(member, params.reference))),
    )
    .handle("uploadBytes", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => chatBytes(member, params.reference))),
    )
    .handle("deleteChat", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => deleteChat(member, params.reference))),
    )
    .handle("resolve", ({ payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => resolveReferences(member, payload.references)),
      ),
    )
    .handle("images", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => listImages(member, params.reference, query)),
      ),
    )
    .handle("uploadImage", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(uploader(payload), (member) =>
          addImage(member, params.reference, payload.file),
        ),
      ),
    )
    .handle("attachments", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => listFiles(member, params.reference, query)),
      ),
    )
    .handle("uploadFile", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(uploader(payload), (member) =>
          addFile(member, params.reference, payload.file),
        ),
      ),
    )
    .handle("removedAttachments", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          listRemovedFiles(member, params.reference, query),
        ),
      ),
    )
    .handle("restoreAttachment", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(actor(payload?.relayedCrew), (member) =>
          restoreFile(member, params.reference, params.id),
        ),
      ),
    )
    .handle("imageBytes", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => issueBytes(member, params.id, "image"))),
    )
    .handle("fileBytes", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => issueBytes(member, params.id))),
    )
    .handle("deleteImage", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(actor(payload?.relayedCrew), (member) =>
          deleteMedia(member, params.id, "image"),
        ),
      ),
    )
    .handle("deleteFile", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(actor(payload?.relayedCrew), (member) =>
          deleteMedia(member, params.id, "file"),
        ),
      ),
    )
    .handle("removeFile", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(actor(payload?.relayedCrew), (member) =>
          deleteMedia(member, params.id, "file", true),
        ),
      ),
    )
    .handle("projectAttachments", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          listProjectAttachments(member, params.reference, query),
        ),
      ),
    )
    .handle("uploadProjectAttachment", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(uploader(payload), (member) =>
          addProjectAttachment(member, params.reference, payload.file),
        ),
      ),
    )
    .handle("projectAttachment", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          projectAttachment(member, params.attachment, params.reference),
        ),
      ),
    )
    .handle("projectAttachmentBytes", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          projectAttachmentBytes(member, params.attachment, params.reference),
        ),
      ),
    )
    .handle("deleteProjectAttachment", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(actor(payload?.relayedCrew), (member) =>
          deleteProjectAttachment(member, params.attachment, params.reference),
        ),
      ),
    );
