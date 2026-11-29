import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { Effect, Layer, Redacted, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { Database } from "./db";
import { CurrentMember, effectiveRole, isAdministrator, otherSignInRoleSource } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, problem } from "./problems";
import { agentCredentials, fleets, users } from "./schema";
import { isUuid, Uuid } from "./validation";

const lifetimeSeconds = 300;
const paths = {
  issue: "/fleets/:fleetId/management-session",
  check: "/fleets/:fleetId/management-session/check",
} as const;
const secretType = "subspace-cli-proxy-management:v1:";
type Secret = Redacted.Redacted<string>;
type Grant = { fleet: string; device: string; expires: number };

function mac(secret: Secret, payload: string) {
  return createHmac("sha256", Redacted.value(secret)).update(secretType).update(payload).digest();
}

export function issueManagementSession(secret: Secret, fleet: string, device: string, now: number) {
  const grant: Grant = { fleet, device, expires: now + lifetimeSeconds };
  const payload = Buffer.from(JSON.stringify(grant)).toString("base64url");
  return {
    session: payload + "." + mac(secret, payload).toString("base64url"),
    expiresIn: lifetimeSeconds,
  };
}

export function sessionDevice(
  secret: Secret,
  session: string,
  fleet: string,
  now: number,
): string | undefined {
  const match = /^([\w-]{1,512})\.([\w-]{43})$/u.exec(session);
  const payload = match?.[1];
  const signature = match?.[2];
  if (!payload || !signature) return undefined;
  const digest = Buffer.from(signature, "base64url");
  if (!timingSafeEqual(mac(secret, payload), digest)) return undefined;
  try {
    const grant: Partial<Grant> = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (
      grant.fleet === fleet &&
      typeof grant.device === "string" &&
      isUuid(grant.device) &&
      typeof grant.expires === "number" &&
      grant.expires > now
    )
      return grant.device;
  } catch {
    return undefined;
  }
  return undefined;
}

export const managementGroup = HttpApiGroup.make("fleetManagement")
  .add(
    HttpApiEndpoint.post("managementSession", paths.issue, {
      params: { fleetId: Uuid },
      success: Schema.Struct({ session: Schema.String, expiresIn: Schema.Int }),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Issues a short-lived CLIProxyAPI session for an administrator with an active paired device. The fleet gateway checks the session against this API before supplying its own management credential.",
    ),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

type ManagementConfig = {
  readonly secret: Secret;
  readonly fleets: ReadonlySet<string>;
  readonly entraAdminRole: string | null;
};

const enabled = (config: ManagementConfig | null, fleet: string): config is ManagementConfig =>
  config?.fleets.has(fleet) === true;

const time = () => Math.floor(Date.now() / 1000);

export const managementHandlers =
  (config: ManagementConfig | null) =>
  (handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof managementGroup>) =>
    handlers.handle("managementSession", ({ params: { fleetId } }) =>
      handleDb(
        Effect.gen(function* () {
          if (!enabled(config, fleetId))
            return yield* Effect.fail(problem(404, "Fleet management is unavailable."));
          const member = yield* CurrentMember;
          if (!isAdministrator(member) || !member.keyCredential)
            return yield* Effect.fail(
              problem(403, "Fleet management requires a paired administrator device."),
            );
          const db = yield* Database;
          const [fleet] = yield* db
            .select({ id: fleets.id })
            .from(fleets)
            .where(and(eq(fleets.id, fleetId), eq(fleets.organisationId, member.organisationId)));
          if (!fleet) return yield* Effect.fail(problem(404, "Fleet not found."));
          return issueManagementSession(config.secret, fleetId, member.keyCredential.id, time());
        }),
      ),
    );

/** The gateway sends only its session cookie to this route. Its upstream key stays on the fleet. */
export function managementCheck(config: ManagementConfig | null) {
  if (!config) return Layer.empty;
  const reply = (status: number) =>
    HttpServerResponse.empty({ status, headers: { "Cache-Control": "private, no-store" } });
  return HttpRouter.add("GET", `${versionedApi}${paths.check}` as const, (request) =>
    Effect.gen(function* () {
      const { fleetId } = yield* HttpRouter.params;
      if (!fleetId || !enabled(config, fleetId)) return reply(403);
      const token = /^Bearer ([^\s]+)$/u.exec(request.headers.authorization ?? "")?.[1];
      const device = token && sessionDevice(config.secret, token, fleetId, time());
      if (!device) return reply(401);
      const db = yield* Database;
      const [member] = yield* db
        .select({ role: users.role, tokenRole: users.tokenRole, agentRank: users.agentRank })
        .from(agentCredentials)
        .innerJoin(
          users,
          and(
            eq(users.id, agentCredentials.userId),
            eq(users.organisationId, agentCredentials.organisationId),
          ),
        )
        .innerJoin(
          fleets,
          and(eq(fleets.id, fleetId), eq(fleets.organisationId, users.organisationId)),
        )
        .where(
          and(
            eq(agentCredentials.id, device),
            isNull(agentCredentials.revokedAt),
            isNull(users.agentRank),
            eq(users.active, true),
          ),
        );
      if (!member || effectiveRole(member, otherSignInRoleSource(config)) !== "admin")
        return reply(403);
      return reply(204);
    }).pipe(Effect.catchCause(() => Effect.succeed(reply(503)))),
  );
}
