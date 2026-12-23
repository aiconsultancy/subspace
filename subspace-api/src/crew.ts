import { Effect, Schema } from "effect";
import type { OpenApi } from "effect/http-api";
import { type Member } from "./identity";
import { problem } from "./problems";
import { Line } from "./validation";

export const RelayedCrew = Schema.Struct({ name: Line(200), model: Line(100) });
/** Reject attribution on human-only routes, including when excess fields are stripped. */
export const NoRelay = Schema.optionalKey(Schema.Null);
export const OptionalRelay = Schema.optional(Schema.NullOr(RelayedCrew));

/** Existing clients may omit the body entirely. Effect decodes an empty body as null. */
export const relayPayload = [Schema.Struct({ relayedCrew: OptionalRelay }), Schema.Null] as const;
export const optionalRequestBody: typeof OpenApi.Transform.Service = (operation) => ({
  ...operation,
  requestBody: { ...operation.requestBody, required: false },
});

export function withCrew(member: Member, relayedCrew?: typeof RelayedCrew.Type | null) {
  if (relayedCrew && member.agentRank !== "captain" && member.agentRank !== "rearAdmiral") {
    return Effect.fail(problem(400, "Only a captain or rear admiral may relay crew work."));
  }
  return Effect.succeed({ ...member, relayedCrew: relayedCrew ?? null });
}
