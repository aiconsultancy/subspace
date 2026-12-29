import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { Effect, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { hasAdmiralAccess } from "./fleet-access-schema";
import { CurrentMember } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { openCodeOfficer } from "./opencode-pairing-roster";
import { endpointErrors, problem } from "./problems";
import { fleetAuthority, withFleetAccessLock } from "./stores/fleet-access";
import {
  activeOpenCodePairing,
  crewPreference,
  saveCrewPreference,
  consumeOpenCodeInvite,
  pendingOpenCodeInvite,
  revokeOpenCodePairing,
  saveOpenCodeInvite,
} from "./stores/opencode-pairings";
import { isUuid, Uuid } from "./validation";

const route = "/fleets/:fleetId/opencode-pairings";
const params = { fleetId: Uuid };
const inviteLifetime = 300;
const deviceLifetime = 30 * 24 * 60 * 60;
const secret = () => randomBytes(32).toString("base64url");
const time = () => Math.floor(Date.now() / 1000);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const headers = { "Cache-Control": "private, no-store" };
const json = (body: object) => HttpServerResponse.jsonUnsafe(body, { headers });
const unavailable = () => problem(404, "OpenCode pairing is unavailable.");

const preferred = Schema.Struct({ officerId: Schema.String, crewId: Schema.String });
const offer = Schema.Struct({
  officers: Schema.Array(openCodeOfficer),
  preferred: Schema.optional(preferred),
});

function pairingOffer(enabled: boolean, fleetId: string, update?: typeof preferred.Type | null) {
  const fleet = fleetId.toLowerCase();
  const work = Effect.gen(function* () {
    const { roster, userId } = yield* authorised(enabled, fleet);
    const choice = update === undefined ? yield* crewPreference(fleet, userId) : update;
    const valid =
      choice &&
      roster.some((ship) => ship.id === choice.officerId && ship.crewIds?.includes(choice.crewId));
    if (update !== undefined) {
      if (choice && !valid)
        return yield* Effect.fail(problem(400, "Choose a current crew member."));
      if (!(yield* saveCrewPreference(fleet, userId, choice)).length)
        return yield* Effect.fail(unavailable());
    }
    return json({ officers: roster, ...(valid && { preferred: choice }) });
  });
  return update === undefined ? work : withFleetAccessLock(fleet, work);
}

export const openCodePairingGroup = HttpApiGroup.make("openCodePairing")
  .add(
    HttpApiEndpoint.get("openCodePairingOffer", route, {
      params,
      success: offer,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("setPreferredCrew", `${route}/preference`, {
      params,
      payload: Schema.Struct({ preferred: Schema.NullOr(preferred) }),
      success: offer,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("openCodePairingInvite", route, {
      params,
      success: Schema.Struct({ code: Schema.String, expiresIn: Schema.Int }),
      error: endpointErrors,
    }),
    HttpApiEndpoint.delete("revokeOpenCodePairing", `${route}/:pairingId`, {
      params: { ...params, pairingId: Uuid },
      success: Schema.Void,
      error: endpointErrors,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const openCodeRedemptionGroup = HttpApiGroup.make("openCodeRedemption")
  .add(
    HttpApiEndpoint.post("redeemOpenCodePairing", `${route}/redeem`, {
      params,
      payload: Schema.Struct({ code: Schema.String.check(Schema.isMaxLength(43)) }),
      success: Schema.Struct({
        pairingId: Uuid,
        expiresAt: Schema.String,
        servers: Schema.Array(
          Schema.Struct({
            ...openCodeOfficer.fields,
            password: Schema.String,
          }),
        ),
      }),
      error: endpointErrors,
    }),
  )
  .prefix(versionedApi);

function pairingAuthority(fleet: string, user: string, device: string) {
  return fleetAuthority(fleet, { user, device }).pipe(
    Effect.map((authority) =>
      authority && hasAdmiralAccess(authority) && authority.pairing && authority.services.pairing
        ? authority
        : undefined,
    ),
  );
}

function authorised(enabled: boolean, fleet: string) {
  return Effect.gen(function* () {
    if (!enabled) return yield* Effect.fail(unavailable());
    const member = yield* CurrentMember;
    const device = member.keyCredential;
    if (!device || member.agentRank)
      return yield* Effect.fail(problem(403, "Fleet pairing requires an active paired device."));
    const authority = yield* pairingAuthority(fleet, member.id, device.id);
    if (!authority || authority.organisationId !== member.organisationId)
      return yield* Effect.fail(unavailable());
    return { roster: authority.roster, userId: member.id, deviceId: device.id };
  });
}

export const openCodePairingHandlers =
  (enabled: boolean) =>
  (
    handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<
      typeof openCodePairingGroup
    >,
  ) =>
    handlers
      .handle("openCodePairingOffer", ({ params: { fleetId } }) =>
        handleDb(pairingOffer(enabled, fleetId)),
      )
      .handle("setPreferredCrew", ({ params: { fleetId }, payload }) =>
        handleDb(pairingOffer(enabled, fleetId, payload.preferred)),
      )
      .handle("openCodePairingInvite", ({ params: { fleetId } }) =>
        handleDb(
          withFleetAccessLock(
            fleetId.toLowerCase(),
            Effect.gen(function* () {
              const { userId, deviceId } = yield* authorised(enabled, fleetId);
              const code = secret();
              yield* saveOpenCodeInvite({
                id: randomUUID(),
                fleetId: fleetId.toLowerCase(),
                userId,
                deviceId,
                codeDigest: digest(code),
                expiresAt: time() + inviteLifetime,
              });
              return json({ code, expiresIn: inviteLifetime });
            }),
          ),
        ),
      )
      .handle("revokeOpenCodePairing", ({ params: { fleetId, pairingId } }) =>
        handleDb(
          Effect.gen(function* () {
            const member = yield* CurrentMember;
            if (!member.keyCredential || member.agentRank)
              return yield* Effect.fail(
                problem(403, "Fleet pairing requires an active paired device."),
              );
            if (
              !(yield* revokeOpenCodePairing(
                fleetId.toLowerCase(),
                pairingId.toLowerCase(),
                member.id,
              ))
            )
              return yield* Effect.fail(unavailable());
            return HttpServerResponse.empty({ status: 204, headers });
          }),
        ),
      );

export const openCodeRedemptionHandlers =
  (enabled: boolean) =>
  (
    handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<
      typeof openCodeRedemptionGroup
    >,
  ) =>
    handlers.handle("redeemOpenCodePairing", ({ params, payload: { code } }) => {
      const fleetId = params.fleetId.toLowerCase();
      return handleDb(
        withFleetAccessLock(
          fleetId,
          Effect.gen(function* () {
            const invalid = () => problem(404, "This pairing link is no longer available.");
            if (!enabled || !/^[\w-]{43}$/u.test(code)) return yield* Effect.fail(invalid());
            const codeDigest = digest(code);
            const invite = yield* pendingOpenCodeInvite(fleetId, codeDigest, time());
            if (!invite) return yield* Effect.fail(invalid());
            const authority = yield* pairingAuthority(fleetId, invite.user_id, invite.device_id);
            if (!authority) return yield* Effect.fail(invalid());

            const expiry = time() + deviceLifetime;
            const compactId = invite.id.replaceAll("-", "");
            const servers = authority.roster.map((officer) => ({
              ...officer,
              password: `sp1.${compactId}.${secret()}`,
            }));
            const grants = servers.map(({ id, origin, password }) => ({
              id,
              origin,
              digest: digest(password),
            }));
            if (
              !(yield* consumeOpenCodeInvite(
                fleetId,
                codeDigest,
                time(),
                expiry,
                JSON.stringify(grants),
              ))
            )
              return yield* Effect.fail(invalid());

            return json({
              pairingId: invite.id,
              expiresAt: new Date(expiry * 1000).toISOString(),
              servers,
            });
          }),
        ),
      );
    });

const grants = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        origin: Schema.String,
        digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
      }),
    ),
  ),
);

function gatewayCredentials(authorization: string | undefined) {
  const encoded = /^Basic ([a-z0-9+/=]{1,140})$/iu.exec(authorization ?? "")?.[1];
  if (!encoded) return undefined;
  const password = /^opencode:(sp1\.([a-f0-9]{32})\.[\w-]{43})$/u.exec(
    Buffer.from(encoded, "base64").toString("utf8"),
  );
  const id = password?.[2];
  return id && password[1]
    ? {
        id: `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`,
        password: password[1],
      }
    : undefined;
}

export function openCodeGatewayCheck(enabled: boolean) {
  const reply = (status: number) => HttpServerResponse.empty({ status, headers });
  return HttpRouter.add("GET", `${versionedApi}${route}/check/:service`, (request) =>
    Effect.gen(function* () {
      const { fleetId, service } = yield* HttpRouter.params;
      const credential = gatewayCredentials(request.headers.authorization);
      if (!enabled || !fleetId || !isUuid(fleetId) || !credential) return reply(401);
      const pairing = yield* activeOpenCodePairing(fleetId.toLowerCase(), credential.id, time());
      if (!pairing) return reply(401);
      const authority = yield* pairingAuthority(fleetId, pairing.user_id, pairing.device_id);
      const origin = authority?.roster.find((item) => item.id === service)?.origin;
      if (!origin) return reply(401);
      const stored = grants(pairing.server_grants);
      const grant =
        stored._tag === "Some" &&
        stored.value.find((item) => item.id === service && item.origin === origin);
      if (
        !grant ||
        !timingSafeEqual(
          Buffer.from(grant.digest, "hex"),
          Buffer.from(digest(credential.password), "hex"),
        )
      )
        return reply(401);
      return reply(204);
    }).pipe(Effect.catchCause(() => Effect.succeed(reply(503)))),
  );
}
