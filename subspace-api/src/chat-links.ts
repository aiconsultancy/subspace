import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  type HttpApiBuilder,
} from "effect/http-api";
import { CurrentMember } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, problem } from "./problems";
import { liveRoutes, type ChatRelay } from "./project-chat-relay";
import { manageLink, type LinkChange } from "./stores/chat-links/policy";
import { transaction } from "./stores/chat-operations/store";
import { Line, Timestamp, Uuid } from "./validation";

export const chatLinksGroup = HttpApiGroup.make("chatLinks")
  .add(
    HttpApiEndpoint.post("slackChallenge", "/project-chat/slack/:workspace/challenge", {
      params: { workspace: Line(256) },
      success: Schema.Struct({ code: Schema.String, expiresAt: Timestamp }),
      error: endpointErrors,
    }),
    HttpApiEndpoint.delete("revokeSlackLink", "/project-chat/slack/:workspace/links/:userId", {
      params: { workspace: Line(256), userId: Uuid },
      success: HttpApiSchema.NoContent,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("setTeamsBinding", "/project-chat/teams/bindings/:userId", {
      params: { userId: Uuid },
      payload: Schema.Struct({ enabled: Schema.Boolean }),
      success: Schema.Struct({ enabled: Schema.Boolean }),
      error: endpointErrors,
    }),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

function manage(relay: ChatRelay, change: LinkChange) {
  return handleDb(
    Effect.gen(function* () {
      const member = yield* CurrentMember;
      return yield* transaction(member.organisationId, ({ rows, questions }) =>
        Effect.gen(function* () {
          const routes =
            relay && member.organisationId === relay.organisationId
              ? [...(yield* liveRoutes(rows, relay)).values()].filter((route) =>
                  change.kind === "teams"
                    ? route.operations?.platform === "teams"
                    : route.operations?.platform === "slack" && route.tenantId === change.workspace,
                )
              : [];
          if (
            !routes.length &&
            (change.kind === "challenge" || (change.kind === "teams" && change.enabled))
          )
            return yield* Effect.fail(problem(404, "Project chat is unavailable."));
          return yield* manageLink(rows, questions.roster, member, change, routes);
        }),
      );
    }),
  );
}

export const chatLinksHandlers =
  (relay: ChatRelay) => (handlers: HttpApiBuilder.Handlers.FromGroup<typeof chatLinksGroup>) =>
    handlers
      .handle("slackChallenge", ({ params }) =>
        Effect.flatMap(manage(relay, { kind: "challenge", ...params }), (result) =>
          result
            ? Effect.succeed(
                HttpServerResponse.jsonUnsafe(result, {
                  headers: { "Cache-Control": "private, no-store" },
                }),
              )
            : Effect.die("Missing Slack challenge"),
        ),
      )
      .handle("revokeSlackLink", ({ params }) =>
        Effect.asVoid(manage(relay, { kind: "revoke", ...params })),
      )
      .handle("setTeamsBinding", ({ params, payload }) =>
        Effect.as(manage(relay, { kind: "teams", ...params, ...payload }), payload),
      );
