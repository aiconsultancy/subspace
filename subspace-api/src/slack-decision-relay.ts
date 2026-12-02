//! An explicitly provisioned Slack relay, with no reusable human credential.

import { createHash, timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { Context, Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, type HttpApiBuilder } from "effect/http-api";
import { Database } from "./db";
import { DecisionChoices } from "./decision-choices";
import { changeDecision, DecisionRef, getDecision, StatusChange } from "./decisions";
import { signedInAs, type RoleSource } from "./identity";
import { handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, problem, Unauthorised } from "./problems";
import { users } from "./schema";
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
const digest = (value: string) => createHash("sha256").update(value).digest();

export function slackDecisionRelayConfig(raw?: string, roleSource: RoleSource = "provisioned") {
  if (!raw) return null;
  try {
    const { secret, ...bindings } = Schema.decodeUnknownSync(Schema.fromJsonString(RelayConfig))(
      raw,
    );
    return { ...bindings, roleSource, secretHash: digest(secret) };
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
  status: StatusChange.fields.status,
  selectedOptionId: StatusChange.fields.selectedOptionId,
  version: Schema.Int,
}).annotate({ parseOptions: { onExcessProperty: "error" } });
const Card = Schema.Struct({
  identifier: DecisionRef,
  title: Schema.String,
  why: Schema.String,
  status: Schema.Literals(["proposed", "accepted", "rejected", "superseded"]),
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

function relayDecision(credential: string | undefined, id: string, actor: typeof Query.Type) {
  return Effect.gen(function* () {
    const relay = yield* SlackDecisionRelay;
    if (!relay) return yield* Effect.fail(problem(404, "Slack decision relay is unavailable."));
    if (!credential || !timingSafeEqual(digest(credential), relay.secretHash))
      return yield* Effect.fail(problem(401, "Slack decision relay credential is invalid."));
    const person = relay.people[actor.user];
    const captain = relay.captains[actor.bot];
    if (actor.team !== relay.workspace || !person || !captain)
      return yield* Effect.fail(problem(403, "This Slack account cannot review this proposal."));
    const db = yield* Database;
    const [stored] = yield* db
      .select()
      .from(users)
      .where(
        and(
          eq(users.organisationId, relay.organisationId),
          eq(users.id, person),
          eq(users.active, true),
          isNull(users.agentRank),
        ),
      );
    if (!stored) return yield* Effect.fail(problem(403, "The linked member is unavailable."));
    const member = signedInAs(stored, relay.roleSource);
    const decision = yield* getDecision(db, member, id);
    if (
      decision.recordedByUserId !== captain ||
      !decision.recordedBy.available ||
      decision.recordedBy.kind !== "agent" ||
      decision.project.archived
    )
      return yield* Effect.fail(problem(404, "This bot does not own that chat proposal."));
    return { decision, member };
  });
}

function card(decision: Effect.Success<ReturnType<typeof getDecision>>) {
  const { identifier, title, why, status, choices, selectedOptionId, chatExpiresAt, version } =
    decision;
  return choices && chatExpiresAt
    ? Effect.succeed({
        identifier,
        title,
        why,
        status,
        choices,
        selectedOptionId,
        chatExpiresAt,
        version,
        canAnswer: decision.canAnswer && Date.parse(chatExpiresAt) > Date.now(),
      })
    : Effect.fail(problem(404, "This decision is not a chat question."));
}

export const slackDecisionHandlers = (
  handlers: HttpApiBuilder.Handlers.FromGroup<typeof slackDecisionGroup>,
) =>
  handlers
    .handle("readSlackQuestion", ({ request, params, query }) =>
      handleDb(
        Effect.flatMap(
          relayDecision(request.headers["x-subspace-slack-relay"], params.decisionId, query),
          ({ decision }) => card(decision),
        ),
      ),
    )
    .handle("answerSlackQuestion", ({ request, params, payload }) =>
      handleDb(
        Effect.gen(function* () {
          const { decision, member } = yield* relayDecision(
            request.headers["x-subspace-slack-relay"],
            params.decisionId,
            payload,
          );
          const result = yield* changeDecision(
            member,
            decision.id,
            {
              status: payload.status,
              version: payload.version,
              selectedOptionId: payload.selectedOptionId,
              chatAnswerSource: {
                kind: "slackMessage",
                reference: `https://app.slack.com/archives/${payload.channel}/p${payload.message.replace(".", "")}`,
              },
            },
            "slack",
          );
          return yield* card(result);
        }),
      ),
    );
