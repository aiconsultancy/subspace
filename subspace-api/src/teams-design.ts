import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  type HttpApiBuilder,
} from "effect/http-api";
import { handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, Unauthorised } from "./problems";
import { listReviews, reviewEvidence, recordReply } from "./stores/teams-reviews/operations";
import { ReviewList, ReviewEvidence } from "./stores/teams-reviews/reads";
import { TeamsReply } from "./stores/teams-reviews/reply";
import { authenticatedReview, type TeamsRelay } from "./teams-design-config";
import { Uuid } from "./validation";

const path = "/fleets/:fleetId/teams-design-requests";
const params = { fleetId: Uuid };
const error = [...endpointErrors, Unauthorised];
const numeric = Schema.String.check(Schema.isPattern(/^[0-9]{1,10}$/u)).pipe(
  Schema.decodeTo(Schema.NumberFromString),
);
export const teamsDesignGroup = HttpApiGroup.make("teamsDesign")
  .add(
    HttpApiEndpoint.get("listTeamsDesignReviews", path, {
      params,
      query: { offset: numeric.check(Schema.isLessThanOrEqualTo(10000)) },
      success: ReviewList,
      error,
    }),
    HttpApiEndpoint.get("getTeamsDesignEvidence", `${path}/:decisionId/evidence`, {
      params: { ...params, decisionId: Uuid },
      query: { version: numeric.check(Schema.isGreaterThan(0)) },
      success: ReviewEvidence,
      error,
    }),
    HttpApiEndpoint.post("answerTeamsDesignReview", "/fleets/:fleetId/teams-design-replies", {
      params,
      payload: TeamsReply,
      success: HttpApiSchema.NoContent,
      error,
    }),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(ValidationErrors);

const privateView = (result: unknown) =>
  HttpServerResponse.jsonUnsafe(result, { headers: { "Cache-Control": "private, no-store" } });
export const teamsDesignHandlers =
  (config: TeamsRelay) => (handlers: HttpApiBuilder.Handlers.FromGroup<typeof teamsDesignGroup>) =>
    handlers
      .handle("listTeamsDesignReviews", ({ request, params, query }) =>
        handleDb(
          Effect.flatMap(
            authenticatedReview(config, request.headers.authorization, params.fleetId),
            (relay) => Effect.map(listReviews(relay, query.offset), privateView),
          ),
        ),
      )
      .handle("getTeamsDesignEvidence", ({ request, params, query }) =>
        handleDb(
          Effect.flatMap(
            authenticatedReview(config, request.headers.authorization, params.fleetId),
            (relay) =>
              Effect.map(reviewEvidence(relay, params.decisionId, query.version), privateView),
          ),
        ),
      )
      .handle("answerTeamsDesignReview", ({ request, params, payload }) =>
        handleDb(
          Effect.flatMap(
            authenticatedReview(config, request.headers.authorization, params.fleetId),
            (relay) => recordReply(relay, payload),
          ),
        ),
      );
