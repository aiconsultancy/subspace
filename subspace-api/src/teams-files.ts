import { teamsFilesActor, type TeamsFilesConfig } from "./teams-files-authority";
import { Effect, Schema } from "effect";
import { HttpServerResponse, Multipart } from "effect/http";
import {
  HttpApi,
  type HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
} from "effect/http-api";
import { ProjectAttachment } from "./media-contract";
import { handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, Unauthorised } from "./problems";
import { addProjectAttachment, listProjectAttachments } from "./project-media";
import { Line, PageQuery } from "./validation";

const { reference, fileName, contentType, sizeBytes, createdAt } = ProjectAttachment.fields;
const item = Schema.Struct({ reference, fileName, contentType, sizeBytes, createdAt }).annotate({
  identifier: "TeamsProjectFile",
});
const path = "/teams/project-files";
const error = [...endpointErrors, Unauthorised];
const chatId = Line(500);
export const teamsFilesGroup = HttpApiGroup.make("teamsFiles")
  .add(
    HttpApiEndpoint.get("listTeamsProjectFiles", path, {
      query: { chatId, cursor: PageQuery.cursor },
      success: Schema.Struct({
        project: Schema.String,
        items: Schema.Array(item),
        nextCursor: Schema.NullOr(Schema.String),
      }),
      error,
    }),
    HttpApiEndpoint.post("uploadTeamsProjectFile", path, {
      query: { chatId },
      payload: Schema.Struct({ file: Multipart.SingleFileSchema }).pipe(
        HttpApiSchema.asMultipart({ maxParts: 1, maxFileSize: 10000000 }),
      ),
      success: item.pipe(HttpApiSchema.status(201)),
      error,
    }),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(ValidationErrors);

// Do not return uploader profiles, project ids, crew attribution or links to the full file list.
const view = (row: typeof item.Type) => ({
  reference: row.reference,
  fileName: row.fileName,
  contentType: row.contentType,
  sizeBytes: row.sizeBytes,
  createdAt: row.createdAt,
});
const privateResponse = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
export const teamsFilesHandlers =
  (config: TeamsFilesConfig) =>
  (handlers: HttpApiBuilder.Handlers.FromGroup<typeof teamsFilesGroup>) =>
    handlers
      .handle("listTeamsProjectFiles", ({ request, query }) =>
        handleDb(
          Effect.gen(function* () {
            const { member, project, projectId } = yield* teamsFilesActor(
              config,
              request.headers.authorization,
              query.chatId,
            );
            const page = yield* listProjectAttachments(member, projectId, {
              uploadedBy: "me",
              cursor: query.cursor,
            });
            return privateResponse({
              project,
              items: page.items.map(view),
              nextCursor: page.nextCursor,
            });
          }),
        ),
      )
      .handle("uploadTeamsProjectFile", ({ request, payload, query }) =>
        handleDb(
          Effect.gen(function* () {
            const { member, projectId } = yield* teamsFilesActor(
              config,
              request.headers.authorization,
              query.chatId,
            );
            const result = yield* addProjectAttachment(member, projectId, payload.file);
            return privateResponse(view(result), 201);
          }),
        ),
      );
