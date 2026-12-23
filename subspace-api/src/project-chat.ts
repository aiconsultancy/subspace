import { Effect, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, type HttpApiBuilder } from "effect/http-api";
import { onBackend } from "./db/selected";
import { CurrentMember } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, Unauthorised } from "./problems";
import { type ChatRelay, Envelope, Topic, verifiedChat } from "./project-chat-relay";
import { getChatTopics, setChatTopics, projectChatAccess } from "./stores/project-members/chat";
import type { ProjectRosterStore } from "./stores/project-members/contract";
import { projectRosterStorePostgres } from "./stores/project-members/postgres";
import { projectRosterStoreSqlite } from "./stores/project-members/sqlite";
import { Uuid } from "./validation";

const withRoster = <A, E, R>(use: (store: ProjectRosterStore) => Effect.Effect<A, E, R>) =>
  onBackend({
    postgres: (db) => use(projectRosterStorePostgres(db)),
    sqlite: (activity) => use(projectRosterStoreSqlite(activity)),
  });

const path = "/projects/:projectId/chat-topics/:userId";
const params = { projectId: Uuid, userId: Uuid };
const topics = Schema.Struct({
  version: Schema.Int,
  topics: Schema.Array(Topic).check(Schema.isMaxLength(64)),
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export const chatTopicsGroup = HttpApiGroup.make("chatTopics")
  .add(
    HttpApiEndpoint.get("getChatTopics", path, { params, success: topics, error: endpointErrors }),
    HttpApiEndpoint.put("setChatTopics", path, {
      params,
      payload: topics,
      success: topics,
      error: endpointErrors,
    }),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const chatTopicsHandlers = (
  handlers: HttpApiBuilder.Handlers.FromGroup<typeof chatTopicsGroup>,
) =>
  handlers
    .handle("getChatTopics", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          withRoster((store) => getChatTopics(store, member, params)),
        ),
      ),
    )
    .handle("setChatTopics", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          withRoster((store) => setChatTopics(store, member, params, payload)),
        ),
      ),
    );

export const projectChatGroup = HttpApiGroup.make("projectChat")
  .add(
    HttpApiEndpoint.post(
      "authoriseProjectChat",
      "/integrations/project-chat/routes/:id/operations/authorise",
      {
        params: { id: Uuid },
        payload: Envelope,
        success: Schema.Struct({
          outcome: Schema.Literal("allowed"),
          project: Schema.String,
          canWrite: Schema.Boolean,
        }),
        error: [...endpointErrors, Unauthorised],
      },
    ),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(ValidationErrors);

export const projectChatHandlers =
  (relay: ChatRelay) => (handlers: HttpApiBuilder.Handlers.FromGroup<typeof projectChatGroup>) =>
    handlers.handle("authoriseProjectChat", ({ request, params, payload }) =>
      handleDb(
        Effect.gen(function* () {
          const { target, source, action, topic } = yield* verifiedChat(
            relay,
            request.headers.authorization,
            params.id,
            payload,
          );
          return yield* withRoster((store) =>
            projectChatAccess(store, target, source, action, topic),
          );
        }),
      ),
    );
