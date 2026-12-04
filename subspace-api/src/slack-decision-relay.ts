//! An explicitly provisioned Slack relay, with no reusable human credential.

import { Context, Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, type HttpApiBuilder } from "effect/http-api";
import { onBackend } from "./db/selected";
import { DecisionChoices } from "./decision-choices";
import { DecisionRef, StatusChange } from "./decisions";
import type { RoleSource } from "./identity";
import { handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, Unauthorised } from "./problems";
import type { SlackDecisionStore } from "./stores/slack-decision-relay/contract";
import { slackDecisionStorePostgres } from "./stores/slack-decision-relay/postgres";
import {
  answerSlackQuestion,
  readSlackQuestion,
  secretDigest,
} from "./stores/slack-decision-relay/policy";
import { slackDecisionStoreSqlite } from "./stores/slack-decision-relay/sqlite";
import { Timestamp, Uuid } from "./validation";

const SlackTeam = Schema.String.check(Schema.isPattern(/^T[A-Z0-9]{2,31}$/u));
const SlackUser = Schema.String.check(Schema.isPattern(/^[UW][A-Z0-9]{2,31}$/u));
const SlackChannel = Schema.String.check(Schema.isPattern(/^[CGD][A-Z0-9]{2,31}$/u));
const SlackTimestamp = Schema.String.check(Schema.isPattern(/^\d{1,16}\.\d{6}$/u));
const RelayConfig = Schema.Struct({
  secret: Schema.String.check(Schema.isMinLength(32)),
  organisationId: Uuid,
  workspace: SlackTeam,
  people: Schema.Record(SlackUser, Uuid),
  captains: Schema.Record(SlackUser, Uuid),
});

export function slackDecisionRelayConfig(raw?: string, roleSource: RoleSource = "provisioned") {
  if (!raw) return null;
  try {
    const { secret, ...bindings } = Schema.decodeUnknownSync(Schema.fromJsonString(RelayConfig))(
      raw,
    );
    return { ...bindings, roleSource, secretHash: secretDigest(secret) };
  } catch {
    throw new Error("SLACK_DECISION_RELAY is not a valid relay configuration.");
  }
}

export class SlackDecisionRelay extends Context.Service<
  SlackDecisionRelay,
  ReturnType<typeof slackDecisionRelayConfig>
>()("subspace/SlackDecisionRelay") {}

const Actor = { team: SlackTeam, bot: SlackUser, user: SlackUser };
const Query = Schema.Struct(Actor);
const Answer = Schema.Struct({
  ...Actor,
  channel: SlackChannel,
  message: SlackTimestamp,
  status: Schema.Literals(["accepted", "rejected"]),
  selectedOptionId: StatusChange.fields.selectedOptionId,
  version: Schema.Int,
}).annotate({ parseOptions: { onExcessProperty: "error" } });
const Card = Schema.Struct({
  identifier: DecisionRef,
  title: Schema.String,
  why: Schema.String,
  status: Schema.Literals(["proposed", "accepted", "rejected", "superseded", "withdrawn"]),
  choices: DecisionChoices,
  selectedOptionId: Schema.NullOr(Schema.String),
  chatExpiresAt: Timestamp,
  version: Schema.Int,
  canAnswer: Schema.Boolean,
});
const route = "/integrations/slack/decision-questions/:decisionId";

export const slackDecisionGroup = HttpApiGroup.make("slackDecisionRelay")
  .add(
    HttpApiEndpoint.get("readSlackQuestion", route, {
      params: { decisionId: DecisionRef },
      query: Query,
      success: Card,
      error: [...endpointErrors, Unauthorised],
    }),
    HttpApiEndpoint.post("answerSlackQuestion", route, {
      params: { decisionId: DecisionRef },
      payload: Answer,
      success: Card,
      error: [...endpointErrors, Unauthorised],
    }),
  )
  .prefix(versionedApi)
  .middleware(ValidationErrors);

const withRelayStore = <A, E, R>(use: (store: SlackDecisionStore) => Effect.Effect<A, E, R>) =>
  onBackend({
    postgres: (db) => use(slackDecisionStorePostgres(db)),
    sqlite: (activity) => use(slackDecisionStoreSqlite(activity)),
  });

export const slackDecisionHandlers = (
  handlers: HttpApiBuilder.Handlers.FromGroup<typeof slackDecisionGroup>,
) =>
  handlers
    .handle("readSlackQuestion", ({ request, params, query }) =>
      handleDb(
        Effect.flatMap(SlackDecisionRelay, (relay) =>
          withRelayStore((store) =>
            readSlackQuestion(
              store,
              relay,
              request.headers["x-subspace-slack-relay"],
              params.decisionId,
              query,
            ),
          ),
        ),
      ),
    )
    .handle("answerSlackQuestion", ({ request, params, payload }) =>
      handleDb(
        Effect.flatMap(SlackDecisionRelay, (relay) =>
          withRelayStore((store) =>
            answerSlackQuestion(
              store,
              relay,
              request.headers["x-subspace-slack-relay"],
              params.decisionId,
              payload,
            ),
          ),
        ),
      ),
    );
