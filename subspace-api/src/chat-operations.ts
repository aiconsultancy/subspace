import { Effect, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, type HttpApiBuilder } from "effect/http-api";
import { handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, Unauthorised } from "./problems";
import { type ChatRelay, Envelope, signedEvent } from "./project-chat-relay";
import { ChatResult } from "./stores/chat-actions/contract";
import { operate } from "./stores/chat-operations/policy";
import { transaction } from "./stores/chat-operations/store";
import { QuestionResult } from "./stores/chat-questions/contract";
import { Uuid } from "./validation";

const purpose = Schema.Literals([
  "pair",
  "admit",
  "apply",
  "deliver",
  "prepare-question",
  "claim-question",
  "question-delivery",
  "record-question",
]);
export const chatOperationsGroup = HttpApiGroup.make("chatOperations")
  .add(
    HttpApiEndpoint.post(
      "projectChatOperation",
      "/integrations/project-chat/routes/:id/operations/:purpose",
      {
        params: { id: Uuid, purpose },
        payload: Envelope,
        error: [...endpointErrors, Unauthorised],
        success: Schema.Union([
          ChatResult,
          QuestionResult,
          Schema.Struct({ outcome: Schema.Literals(["applied", "linked"]) }),
          Schema.Struct({ outcome: Schema.Literal("admitted"), admissionId: Uuid }),
        ]),
      },
    ),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(ValidationErrors);
export const chatOperationsHandlers =
  (relay: ChatRelay) => (handlers: HttpApiBuilder.Handlers.FromGroup<typeof chatOperationsGroup>) =>
    handlers.handle("projectChatOperation", ({ request, params, payload }) =>
      handleDb(
        Effect.flatMap(
          signedEvent(relay, request.headers.authorization, params.id, payload, params.purpose),
          ({ organisationId, resolve }) =>
            transaction(organisationId, (store) =>
              Effect.flatMap(resolve(store), (event) => operate(store, event)),
            ),
        ),
      ),
    );
