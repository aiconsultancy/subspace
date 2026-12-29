import { createHmac, timingSafeEqual } from "node:crypto";
import { Effect, Layer, Redacted, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { changes, checkouts, crewCheckouts, crewDiff, crewPatch, filePatch } from "./crew-changes";
import { FleetReadService, hasAdmiralAccess } from "./fleet-access-schema";
import { CurrentMember, effectiveRole, type RoleSource, usesTokenRoles } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, problem } from "./problems";
import { effectiveFleetRole, fleetAuthority } from "./stores/fleet-access";
import { isUuid, Uuid } from "./validation";

const lifetimeSeconds = 300;
const paths = {
  issue: "/fleets/:fleetId/management-session",
  check: "/fleets/:fleetId/management-session/check",
  read: "/fleets/:fleetId/service-read-session",
  readCheck: "/fleets/:fleetId/service-read-session/check/:service",
  officerCode: "/fleets/:fleetId/officer-code-session",
  officerCodeCheck: "/fleets/:fleetId/officer-code-session/check",
} as const;
type ElevatedPurpose = "management" | "officerCode";
type Purpose = ElevatedPurpose | FleetReadService;
const secretType = {
  management: "subspace-cli-proxy-management:v2:",
  officerCode: "subspace-officer-code:v2:",
  stargate: "subspace-stargate-read:v1:",
  agentsview: "subspace-agentsview-read:v1:",
} as const;
type Secret = Redacted.Redacted<string>;
type SessionAccess = {
  user: string;
  device?: string;
  revision: number;
  /** Only a read issued on inherited authority can rely on it at the gateway. */
  adminSource?: RoleSource;
  origin?: string;
};
type Grant = SessionAccess & { fleet: string; expires: number };

function mac(secret: Secret, purpose: Purpose, payload: string) {
  return createHmac("sha256", Redacted.value(secret))
    .update(secretType[purpose])
    .update(payload)
    .digest();
}

function issueManagementSession(
  secret: Secret,
  fleet: string,
  now: number,
  purpose: Purpose,
  access: SessionAccess,
) {
  const grant: Grant = { fleet, expires: now + lifetimeSeconds, ...access };
  const payload = Buffer.from(JSON.stringify(grant)).toString("base64url");
  return {
    session: payload + "." + mac(secret, purpose, payload).toString("base64url"),
    expiresIn: lifetimeSeconds,
  };
}

function sessionGrant(
  secret: Secret,
  session: string,
  fleet: string,
  now: number,
  purpose: Purpose,
): Grant | undefined {
  const match = /^([\w-]{1,1024})\.([\w-]{43})$/u.exec(session);
  const payload = match?.[1];
  const signature = match?.[2];
  if (!payload || !signature) return undefined;
  const digest = Buffer.from(signature, "base64url");
  if (digest.length !== 32 || !timingSafeEqual(mac(secret, purpose, payload), digest))
    return undefined;
  try {
    const grant: Partial<Grant> = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (
      grant.fleet === fleet &&
      typeof grant.user === "string" &&
      isUuid(grant.user) &&
      (grant.device === undefined || (typeof grant.device === "string" && isUuid(grant.device))) &&
      (grant.adminSource === undefined ||
        grant.adminSource === "token" ||
        grant.adminSource === "lowerOfBoth" ||
        grant.adminSource === "provisioned") &&
      typeof grant.revision === "number" &&
      typeof grant.expires === "number" &&
      grant.expires > now
    )
      return {
        fleet,
        user: grant.user,
        device: grant.device,
        expires: grant.expires,
        revision: grant.revision,
        adminSource: grant.adminSource,
        origin: grant.origin,
      };
  } catch {
    return undefined;
  }
  return undefined;
}

const session = Schema.Struct({ session: Schema.String, expiresIn: Schema.Int });
const readSession = Schema.Struct({ ...session.fields, origin: Schema.String });

export const managementGroup = HttpApiGroup.make("fleetManagement")
  .add(crewCheckouts, crewDiff, crewPatch)
  .add(
    HttpApiEndpoint.post("managementSession", paths.issue, {
      params: { fleetId: Uuid },
      success: session,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Issues a short-lived CLIProxyAPI session for a permitted operator with an active paired device. The fleet gateway checks the session against this API before supplying its own management credential.",
    ),
  )
  .add(
    HttpApiEndpoint.post("officerCodeSession", paths.officerCode, {
      params: { fleetId: Uuid },
      success: session,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Issues a short-lived OfficerCode session to a fleet admiral or fleet administrator with OfficerCode permission on a paired device.",
    ),
  )
  .add(
    HttpApiEndpoint.post("fleetReadSession", paths.read, {
      params: { fleetId: Uuid },
      payload: Schema.Struct({ service: FleetReadService }),
      success: readSession,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Issues a short-lived session for an observer or higher to read one fleet service.",
    ),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

type ManagementConfig = { readonly secret: Secret; readonly pairing: boolean };
type Authority = NonNullable<Effect.Success<ReturnType<typeof fleetAuthority>>>;

function permitted(authority: Authority, purpose: Purpose, inheritedRead: boolean) {
  if (purpose === "stargate" || purpose === "agentsview")
    return Boolean((authority.role || inheritedRead) && authority.services[purpose]);
  if (!hasAdmiralAccess(authority)) return false;
  return purpose === "officerCode"
    ? authority.officerCode && authority.services.officerCode
    : authority.providers && authority.services.providers;
}

const time = () => Math.floor(Date.now() / 1000);

export const managementHandlers =
  (config: ManagementConfig | null) =>
  (
    handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof managementGroup>,
  ) => {
    const authorise = (rawFleetId: string, purpose: Purpose) =>
      handleDb(
        Effect.gen(function* () {
          if (!config) return yield* Effect.fail(problem(404, "Fleet sessions are unavailable."));
          const fleetId = rawFleetId.toLowerCase();
          const member = yield* CurrentMember;
          const read = purpose === "stargate" || purpose === "agentsview";
          const device = member.keyCredential;
          if (!config.pairing && (!read || device))
            return yield* Effect.fail(
              problem(403, "Fleet sessions from paired devices are disabled."),
            );
          if (!read && !device)
            return yield* Effect.fail(
              problem(403, "Fleet management requires an active paired device."),
            );
          const authority = yield* fleetAuthority(
            fleetId,
            device ? { user: member.id, device: device.id } : { user: member.id },
          );
          const inheritedRead = Boolean(
            read &&
            authority &&
            !authority.role &&
            effectiveFleetRole(member, authority) === "fleetAdmin",
          );
          if (
            !authority ||
            authority.organisationId !== member.organisationId ||
            !permitted(authority, purpose, inheritedRead)
          )
            return yield* Effect.fail(
              problem(403, "This account cannot access the fleet service."),
            );
          const origin = read ? (authority.services[purpose] ?? undefined) : undefined;
          const issued = issueManagementSession(config.secret, fleetId, time(), purpose, {
            user: member.id,
            device: device?.id,
            revision: authority.version,
            adminSource: inheritedRead ? member.roleSource : undefined,
            origin,
          });
          return { issued, origin };
        }),
      );
    const privateResponse = (body: unknown) =>
      HttpServerResponse.jsonUnsafe(body, { headers: { "Cache-Control": "private, no-store" } });
    const issue = (fleetId: string, purpose: Purpose) =>
      Effect.map(authorise(fleetId, purpose), ({ issued }) => privateResponse(issued));
    const readAccess = (fleetId: string, service: FleetReadService) =>
      Effect.gen(function* () {
        const { issued, origin } = yield* authorise(fleetId, service);
        if (!origin) return yield* Effect.fail(problem(403, "Fleet service unavailable."));
        return { ...issued, origin };
      });
    const gateway = (fleetId: string) => readAccess(fleetId, "stargate");
    return handlers
      .handle("crewCheckouts", ({ params }) =>
        gateway(params.fleetId).pipe(
          Effect.flatMap((access) => checkouts(access, params.captain)),
          Effect.map(privateResponse),
        ),
      )
      .handle("crewDiff", ({ params, query }) =>
        gateway(params.fleetId).pipe(
          Effect.flatMap((access) => changes(access, params, query)),
          Effect.map(privateResponse),
        ),
      )
      .handle("crewPatch", ({ params, query }) =>
        gateway(params.fleetId).pipe(
          Effect.flatMap((access) => filePatch(access, params, query)),
          Effect.map(privateResponse),
        ),
      )
      .handle("managementSession", ({ params: { fleetId } }) => issue(fleetId, "management"))
      .handle("officerCodeSession", ({ params: { fleetId } }) => issue(fleetId, "officerCode"))
      .handle("fleetReadSession", ({ params: { fleetId }, payload: { service } }) =>
        readAccess(fleetId, service).pipe(Effect.map(privateResponse)),
      );
  };

/** The gateway sends only its session to this route. Its upstream key stays on the fleet. */
export function managementCheck(config: ManagementConfig | null, tokenRoles: boolean) {
  if (!config) return Layer.empty;
  const reply = (status: number) =>
    HttpServerResponse.empty({ status, headers: { "Cache-Control": "private, no-store" } });
  const check = (
    path: typeof paths.check | typeof paths.officerCodeCheck | typeof paths.readCheck,
    elevated?: ElevatedPurpose,
  ) =>
    HttpRouter.add("GET", `${versionedApi}${path}` as const, (request) =>
      Effect.gen(function* () {
        const { fleetId, service } = yield* HttpRouter.params;
        const read = service === "stargate" || service === "agentsview" ? service : undefined;
        const purpose = elevated ?? read;
        if (!fleetId || !isUuid(fleetId) || !purpose) return reply(403);
        const id = fleetId.toLowerCase();
        const token = /^Bearer ([^\s]+)$/u.exec(request.headers.authorization ?? "")?.[1];
        const grant = token && sessionGrant(config.secret, token, id, time(), purpose);
        if (!grant || (!read && !grant.device)) return reply(401);
        if (!config.pairing && (!read || grant.device)) return reply(403);
        const authority = yield* fleetAuthority(
          id,
          grant.device ? { user: grant.user, device: grant.device } : { user: grant.user },
        );
        // Re-read the active user's role on every check. A change of sign-in policy
        // invalidates inherited access until the client obtains a new session.
        const source = grant.adminSource;
        const inheritedRead = Boolean(
          read &&
          authority &&
          source &&
          usesTokenRoles({ roleSource: source }) === tokenRoles &&
          effectiveRole({ role: authority.orgRole, tokenRole: authority.tokenRole }, source) ===
            "admin",
        );
        const allowed =
          authority &&
          authority.version === grant.revision &&
          permitted(authority, purpose, inheritedRead) &&
          (!read ||
            (authority.services[read] === grant.origin &&
              grant.origin === request.headers["x-subspace-service-origin"]));
        return reply(allowed ? 204 : 403);
      }).pipe(Effect.catchCause(() => Effect.succeed(reply(503)))),
    );
  return Layer.mergeAll(
    check(paths.check, "management"),
    check(paths.officerCodeCheck, "officerCode"),
    check(paths.readCheck),
  );
}
