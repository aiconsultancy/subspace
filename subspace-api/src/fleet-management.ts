import { createHmac, timingSafeEqual } from "node:crypto";
import { Effect, Layer, Redacted, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { onBackend } from "./db/selected";
import { CurrentMember, isAdministrator } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, problem } from "./problems";
import { managementReadsPostgres } from "./stores/fleet-management/postgres";
import { canManageFleet, type ManagementReads } from "./stores/fleet-management/reads";
import { managementReadsSqlite } from "./stores/fleet-management/sqlite";
import { isUuid, Uuid } from "./validation";

const lifetimeSeconds = 300;
const paths = {
  issue: "/fleets/:fleetId/management-session",
  check: "/fleets/:fleetId/management-session/check",
  officerCode: "/fleets/:fleetId/officer-code-session",
  officerCodeCheck: "/fleets/:fleetId/officer-code-session/check",
} as const;
type Purpose = "management" | "officerCode";
const secretType = {
  management: "subspace-cli-proxy-management:v1:",
  officerCode: "subspace-officer-code:v1:",
} as const;
type Secret = Redacted.Redacted<string>;
type Grant = { fleet: string; device: string; expires: number };

function mac(secret: Secret, purpose: Purpose, payload: string) {
  return createHmac("sha256", Redacted.value(secret))
    .update(secretType[purpose])
    .update(payload)
    .digest();
}

export function issueManagementSession(
  secret: Secret,
  fleet: string,
  device: string,
  now: number,
  purpose: Purpose = "management",
) {
  const grant: Grant = { fleet, device, expires: now + lifetimeSeconds };
  const payload = Buffer.from(JSON.stringify(grant)).toString("base64url");
  return {
    session: payload + "." + mac(secret, purpose, payload).toString("base64url"),
    expiresIn: lifetimeSeconds,
  };
}

export function sessionDevice(
  secret: Secret,
  session: string,
  fleet: string,
  now: number,
  purpose: Purpose = "management",
): string | undefined {
  const match = /^([\w-]{1,512})\.([\w-]{43})$/u.exec(session);
  const payload = match?.[1];
  const signature = match?.[2];
  if (!payload || !signature) return undefined;
  const digest = Buffer.from(signature, "base64url");
  if (!timingSafeEqual(mac(secret, purpose, payload), digest)) return undefined;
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
  .add(
    HttpApiEndpoint.post("officerCodeSession", paths.officerCode, {
      params: { fleetId: Uuid },
      success: Schema.Struct({ session: Schema.String, expiresIn: Schema.Int }),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Issues a short-lived OfficerCode session to a paired fleet administrator.",
    ),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

type ManagementConfig = {
  readonly secret: Secret;
  readonly fleets: ReadonlySet<string>;
  readonly officerCodeFleets?: ReadonlySet<string>;
  readonly entraAdminRole: string | null;
};

const enabled = (
  config: ManagementConfig | null,
  fleet: string,
  purpose: Purpose,
): config is ManagementConfig =>
  (purpose === "management" ? config?.fleets : config?.officerCodeFleets)?.has(fleet) === true;

const time = () => Math.floor(Date.now() / 1000);

/** Runs one management read against the selected backend's database. */
export const onManagementReads = <A, E, R>(
  read: (reads: ManagementReads) => Effect.Effect<A, E, R>,
) =>
  onBackend({
    postgres: (db) => read(managementReadsPostgres(db)),
    sqlite: ({ db }) => read(managementReadsSqlite(db)),
  });

export const managementHandlers =
  (config: ManagementConfig | null) =>
  (
    handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof managementGroup>,
  ) => {
    const issue = (fleetId: string, purpose: Purpose) =>
      handleDb(
        Effect.gen(function* () {
          if (!enabled(config, fleetId, purpose))
            return yield* Effect.fail(problem(404, "Fleet management is unavailable."));
          const member = yield* CurrentMember;
          if (!isAdministrator(member) || !member.keyCredential)
            return yield* Effect.fail(
              problem(403, "Fleet management requires a paired administrator device."),
            );
          const visible = yield* onManagementReads((reads) =>
            reads.fleetExists(member.organisationId, fleetId),
          );
          if (!visible) return yield* Effect.fail(problem(404, "Fleet not found."));
          return issueManagementSession(
            config.secret,
            fleetId,
            member.keyCredential.id,
            time(),
            purpose,
          );
        }),
      );
    return handlers
      .handle("managementSession", ({ params: { fleetId } }) => issue(fleetId, "management"))
      .handle("officerCodeSession", ({ params: { fleetId } }) => issue(fleetId, "officerCode"));
  };

/** The gateway sends only its session cookie to this route. Its upstream key stays on the fleet. */
export function managementCheck(config: ManagementConfig | null) {
  if (!config) return Layer.empty;
  const reply = (status: number) =>
    HttpServerResponse.empty({ status, headers: { "Cache-Control": "private, no-store" } });
  const check = (path: typeof paths.check | typeof paths.officerCodeCheck, purpose: Purpose) =>
    HttpRouter.add("GET", `${versionedApi}${path}` as const, (request) =>
      Effect.gen(function* () {
        const { fleetId } = yield* HttpRouter.params;
        if (!fleetId || !enabled(config, fleetId, purpose)) return reply(403);
        const token = /^Bearer ([^\s]+)$/u.exec(request.headers.authorization ?? "")?.[1];
        const device = token && sessionDevice(config.secret, token, fleetId, time(), purpose);
        if (!device) return reply(401);
        const allowed = yield* onManagementReads((reads) =>
          canManageFleet(reads, config, fleetId, device),
        );
        return reply(allowed ? 204 : 403);
      }).pipe(Effect.catchCause(() => Effect.succeed(reply(503)))),
    );
  return Layer.merge(
    check(paths.check, "management"),
    check(paths.officerCodeCheck, "officerCode"),
  );
}
