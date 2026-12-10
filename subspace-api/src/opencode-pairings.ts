import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { Effect, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { onManagementReads } from "./fleet-management";
import { CurrentMember, isAdministrator } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { openCodeOfficer, type OpenCodeOfficer } from "./opencode-pairing-roster";
import { endpointErrors, problem } from "./problems";
import { canManageFleet } from "./stores/fleet-management/reads";
import {
  activeOpenCodePairing,
  consumeOpenCodeInvite,
  pendingOpenCodeInvite,
  revokeOpenCodePairing,
  saveOpenCodeInvite,
} from "./stores/opencode-pairings";
import { Uuid } from "./validation";

type Options = {
  readonly openCodeRosters: ReadonlyMap<string, readonly OpenCodeOfficer[]>;
  readonly entraAdminRole: string | null;
};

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

export const openCodePairingGroup = HttpApiGroup.make("openCodePairing")
  .add(
    HttpApiEndpoint.get("openCodePairingOffer", route, {
      params,
      success: Schema.Struct({ officers: Schema.Array(openCodeOfficer) }),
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

function authorised(options: Options | null, fleet: string) {
  return Effect.gen(function* () {
    const roster = options?.openCodeRosters.get(fleet);
    if (!options || !roster) return yield* Effect.fail(unavailable());
    const member = yield* CurrentMember;
    const device = member.keyCredential;
    if (!device || !isAdministrator(member))
      return yield* Effect.fail(
        problem(403, "Fleet pairing requires a paired administrator device."),
      );
    const allowed = yield* onManagementReads((reads) =>
      canManageFleet(reads, options, fleet, device.id),
    );
    if (!allowed) return yield* Effect.fail(unavailable());
    return { roster, userId: member.id, deviceId: device.id };
  });
}

export const openCodePairingHandlers =
  (options: Options | null) =>
  (
    handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<
      typeof openCodePairingGroup
    >,
  ) =>
    handlers
      .handle("openCodePairingOffer", ({ params: { fleetId } }) =>
        handleDb(
          authorised(options, fleetId).pipe(Effect.map(({ roster }) => json({ officers: roster }))),
        ),
      )
      .handle("openCodePairingInvite", ({ params: { fleetId } }) =>
        handleDb(
          Effect.gen(function* () {
            const { userId, deviceId } = yield* authorised(options, fleetId);
            const code = secret();
            yield* saveOpenCodeInvite({
              id: randomUUID(),
              fleetId,
              userId,
              deviceId,
              codeDigest: digest(code),
              expiresAt: time() + inviteLifetime,
            });
            return json({ code, expiresIn: inviteLifetime });
          }),
        ),
      )
      .handle("revokeOpenCodePairing", ({ params: { fleetId, pairingId } }) =>
        handleDb(
          Effect.gen(function* () {
            const member = yield* CurrentMember;
            if (!member.keyCredential || !isAdministrator(member))
              return yield* Effect.fail(
                problem(403, "Fleet pairing requires a paired administrator device."),
              );
            if (!(yield* revokeOpenCodePairing(fleetId, pairingId, member.id)))
              return yield* Effect.fail(unavailable());
            return HttpServerResponse.empty({ status: 204, headers });
          }),
        ),
      );

export const openCodeRedemptionHandlers =
  (options: Options | null) =>
  (
    handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<
      typeof openCodeRedemptionGroup
    >,
  ) =>
    handlers.handle("redeemOpenCodePairing", ({ params: { fleetId }, payload: { code } }) =>
      handleDb(
        Effect.gen(function* () {
          const roster = options?.openCodeRosters.get(fleetId);
          const invalid = () => problem(404, "This pairing link is no longer available.");
          if (!options || !roster || !/^[\w-]{43}$/u.test(code))
            return yield* Effect.fail(invalid());
          const codeDigest = digest(code);
          const invite = yield* pendingOpenCodeInvite(fleetId, codeDigest, time());
          if (
            !invite ||
            !(yield* onManagementReads((reads) =>
              canManageFleet(reads, options, fleetId, invite.device_id),
            ))
          )
            return yield* Effect.fail(invalid());

          const expiry = time() + deviceLifetime;
          const compactId = invite.id.replaceAll("-", "");
          const servers = roster.map((officer) => ({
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

export function openCodeGatewayCheck(options: Options | null) {
  const reply = (status: number) => HttpServerResponse.empty({ status, headers });
  return HttpRouter.add("GET", `${versionedApi}${route}/check/:service`, (request) =>
    Effect.gen(function* () {
      const { fleetId, service } = yield* HttpRouter.params;
      const origin =
        fleetId &&
        options?.openCodeRosters.get(fleetId)?.find((item) => item.id === service)?.origin;
      const credential = gatewayCredentials(request.headers.authorization);
      if (!options || !fleetId || !origin || !credential) return reply(401);
      const pairing = yield* activeOpenCodePairing(fleetId, credential.id, time());
      const stored = grants(pairing?.server_grants);
      const grant =
        stored._tag === "Some" &&
        stored.value.find((item) => item.id === service && item.origin === origin);
      if (
        !pairing ||
        !grant ||
        !timingSafeEqual(
          Buffer.from(grant.digest, "hex"),
          Buffer.from(digest(credential.password), "hex"),
        )
      )
        return reply(401);
      const allowed = yield* onManagementReads((reads) =>
        canManageFleet(reads, options, fleetId, pairing.device_id),
      );
      return reply(allowed ? 204 : 401);
    }).pipe(Effect.catchCause(() => Effect.succeed(reply(503)))),
  );
}
