import { transaction } from "./stores/chat-operations/store";
import { Effect, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, type HttpApiBuilder } from "effect/http-api";
import { onBackend } from "./db/selected";
import { CurrentMember } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, Unauthorised } from "./problems";
import { type ChatRelay, Envelope, Topic, verifiedChat } from "./project-chat-relay";
import {
  getChatTopics,
  setChatTopics,
  projectChatAccess,
  projectConversation,
} from "./stores/project-members/chat";
import type { ProjectRosterEdits, ProjectRosterStore } from "./stores/project-members/contract";
import { projectRosterStorePostgres } from "./stores/project-members/postgres";
import { projectRosterStoreSqlite } from "./stores/project-members/sqlite";
import { Uuid } from "./validation";

const withRoster = <A, E, R>(use: (store: ProjectRosterStore) => Effect.Effect<A, E, R>) =>
  onBackend({
    postgres: (db) => use(projectRosterStorePostgres(db)),
    sqlite: (activity) => use(projectRosterStoreSqlite(activity)),
  });

function linkedRoster<A, E>(
  claim: Effect.Success<ReturnType<typeof verifiedChat>>,
  use: (edits: ProjectRosterEdits) => Effect.Effect<A, E>,
) {
  const { route, target, actorId } = claim;
  const operations = route.operations;
  if (!operations)
    return withRoster((store) => store.transaction(use, target.organisationId, "read"));
  return transaction(target.organisationId, (store) =>
    Effect.andThen(
      store.links.verify({ ...target, ...operations, tenantId: route.tenantId, actorId }),
      () => use(store.questions.roster),
    ),
  );
}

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

const operations = "/integrations/project-chat/routes/:id/operations";
const signed = {
  params: { id: Uuid },
  payload: Envelope,
  error: [...endpointErrors, Unauthorised],
} as const;

export const projectChatGroup = HttpApiGroup.make("projectChat")
  .add(
    HttpApiEndpoint.post("authoriseProjectChat", `${operations}/authorise`, {
      ...signed,
      success: Schema.Struct({
        outcome: Schema.Literal("allowed"),
        project: Schema.String,
        canWrite: Schema.Boolean,
      }),
    }),
    HttpApiEndpoint.post("checkProjectChat", `${operations}/check`, {
      ...signed,
      success: Schema.Struct({ outcome: Schema.Literal("available") }),
    }),
    HttpApiEndpoint.post("readProjectConversation", `${operations}/conversation`, {
      ...signed,
      success: Schema.Struct({
        outcome: Schema.Literal("conversation"),
        canWrite: Schema.Boolean,
        status: Schema.Struct({
          project: Schema.String,
          issues: Schema.Array(Schema.Struct({ state: Schema.String, count: Schema.Int })),
          update: Schema.NullOr(Schema.String),
        }),
      }),
    }),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(ValidationErrors);

export const projectChatHandlers =
  (relay: ChatRelay) => (handlers: HttpApiBuilder.Handlers.FromGroup<typeof projectChatGroup>) =>
    handlers
      .handle("authoriseProjectChat", ({ request, params, payload }) =>
        handleDb(
          Effect.flatMap(
            verifiedChat(relay, request.headers.authorization, params.id, payload, "authorise"),
            (claim) => linkedRoster(claim, (store) => projectChatAccess(store, claim)),
          ),
        ),
      )
      .handle("checkProjectChat", ({ request, params, payload }) =>
        handleDb(
          Effect.flatMap(
            verifiedChat(relay, request.headers.authorization, params.id, payload, "check"),
            (claim) =>
              linkedRoster(claim, (store) =>
                Effect.as(projectChatAccess(store, claim), { outcome: "available" as const }),
              ),
          ),
        ),
      )
      .handle("readProjectConversation", ({ request, params, payload }) =>
        handleDb(
          Effect.flatMap(
            verifiedChat(relay, request.headers.authorization, params.id, payload, "conversation"),
            (claim) => linkedRoster(claim, (store) => projectConversation(store, claim)),
          ),
        ),
      );
