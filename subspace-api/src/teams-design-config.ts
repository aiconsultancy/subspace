import { createHash, timingSafeEqual } from "node:crypto";
import { Effect, Schema } from "effect";
import type { RoleSource } from "./identity";
import { problem } from "./problems";
import { Line, Uuid } from "./validation";

const id = Uuid.check(Schema.makeFilter((s) => s === s.toLowerCase()));
const installation = Schema.Struct({
  secret: Line(512).check(Schema.isMinLength(32)),
  organisationId: id,
  fleetId: id,
  officerId: id,
  projectId: id,
  tenantId: id,
  conversationId: Line(500),
});
const digest = (token: string) => createHash("sha256").update(token).digest();
export function teamsDesignConfig(raw: string | undefined, source: RoleSource) {
  if (!raw) return null;
  try {
    const { secret, ...target } = Schema.decodeUnknownSync(Schema.fromJsonString(installation), {
      onExcessProperty: "error",
    })(raw);
    return { target, source, credential: digest("Bearer " + secret) };
  } catch {
    throw new Error(
      "TEAMS_DESIGN_RELAY requires a dedicated secret, lowercase UUIDs and a Teams conversation.",
    );
  }
}
export type TeamsRelay = ReturnType<typeof teamsDesignConfig>;
export const authenticatedReview = Effect.fnUntraced(function* (
  relay: TeamsRelay,
  authorization: string | undefined,
  fleetId: string,
) {
  if (!relay || relay.target.fleetId !== fleetId)
    return yield* Effect.fail(problem(404, "Teams reviews are unavailable."));
  if (!authorization || !timingSafeEqual(relay.credential, digest(authorization)))
    return yield* Effect.fail(problem(401, "Invalid relay credential."));
  return relay;
});
