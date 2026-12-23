import { Effect, Schema } from "effect";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import { externalClockTolerance } from "./auth";
import { onBackend } from "./db/selected";
import type { RoleSource } from "./identity";
import { organisationTransaction } from "./organisation-lock";
import { problem } from "./problems";
import { authorityPostgres, authoritySqlite } from "./stores/teams-files/authority";
import { graphMembership, type Fetcher } from "./teams-files-graph";
import { isUuid, Line, Uuid } from "./validation";

const teamsClients = new Set([
  "1fec8e78-bce4-4aaf-ab1b-5451cc387264", // Teams desktop and mobile
  "5e3ce6c0-2b1f-4285-8d4b-75ee78787346", // Teams web
]);
const id = Uuid.check(Schema.makeFilter((value) => value === value.toLowerCase()));
const Installation = Schema.Struct({
  tenantId: id,
  audience: id,
  clientSecret: Line(512),
  organisationId: id,
  projectId: id,
  fleetId: id,
  officerId: id,
  chatId: Line(500).check(Schema.makeFilter((value) => value !== "." && value !== "..")),
});
export function teamsFilesConfig(
  raw: string | undefined,
  source: RoleSource,
  request: Fetcher = fetch,
) {
  if (!raw) return null;
  try {
    const config = Schema.decodeUnknownSync(Schema.fromJsonString(Installation), {
      onExcessProperty: "error",
    })(raw);
    const { clientSecret: _, ...target } = config;
    const { tenantId, audience } = target;
    const tenant = `https://login.microsoftonline.com/${tenantId}`;
    const keys = createRemoteJWKSet(new URL(tenant + "/discovery/v2.0/keys"), {
      [customFetch]: (url, options) => request(url, { ...options, redirect: "error" }),
    });
    const authenticate = async (token: string) => {
      const { payload } = await jwtVerify(token, keys, {
        issuer: tenant + "/v2.0",
        audience,
        algorithms: ["RS256"],
        clockTolerance: externalClockTolerance,
        requiredClaims: ["exp", "iat", "ver", "oid", "tid", "azp", "scp"],
      });
      if (
        payload.ver !== "2.0" ||
        payload.aud !== audience ||
        payload.tid !== tenantId ||
        payload.idtyp === "app" ||
        typeof payload.oid !== "string" ||
        !isUuid(payload.oid) ||
        typeof payload.azp !== "string" ||
        !teamsClients.has(payload.azp.toLowerCase()) ||
        typeof payload.scp !== "string" ||
        !payload.scp.split(" ").includes("access_as_user") ||
        payload.iat! > Date.now() / 1000 + externalClockTolerance
      )
        throw new Error("Invalid Teams identity.");
      return payload.oid.toLowerCase();
    };
    return { ...target, source, authenticate, memberOfChat: graphMembership(config, request) };
  } catch {
    throw new Error(
      "TEAMS_FILES requires a dedicated Entra app, tenant, group chat, organisation, officer, fleet and project.",
    );
  }
}
export type TeamsFilesConfig = ReturnType<typeof teamsFilesConfig>;

export function teamsFilesActor(
  config: TeamsFilesConfig,
  authorization: string | undefined,
  chatId: string,
) {
  return Effect.gen(function* () {
    if (!config || config.chatId !== chatId)
      return yield* Effect.fail(problem(404, "Teams project files are unavailable."));
    const token = /^Bearer ([^\s]+)$/iu.exec(authorization ?? "")?.[1];
    if (!token) return yield* Effect.fail(problem(401, "Teams sign-in required."));
    const subject = yield* Effect.tryPromise({
      try: () => config.authenticate(token),
      catch: () => problem(401, "Teams sign-in required."),
    });
    if (
      !(yield* Effect.tryPromise({
        try: (signal) => config.memberOfChat(subject, signal),
        catch: () => problem(503, "Teams membership unavailable."),
      }))
    )
      return yield* Effect.fail(problem(403, "Teams project files are unavailable."));
    const account = { provider: "entra", externalOrganisation: config.tenantId, subject } as const;
    return yield* onBackend({
      postgres: (db) =>
        organisationTransaction(db, config.organisationId, (tx) =>
          authorityPostgres(tx)(config, account),
        ),
      sqlite: ({ db }) => db.transaction((tx) => authoritySqlite(tx)(config, account)),
    });
  });
}
