import { sql, type SQL } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import { externalClockTolerance } from "./auth";
import { onBackend } from "./db/selected";
import { signedInAs, type RoleSource } from "./identity";
import { organisationTransaction } from "./organisation-lock";
import { problem } from "./problems";
import type { FleetOwnershipReads } from "./stores/fleet-ownership/contract";
import { lockProjectFleetsWith } from "./stores/fleet-ownership/policy";
import { fleetOwnershipPostgres } from "./stores/fleet-ownership/postgres";
import { fleetOwnershipSqlite } from "./stores/fleet-ownership/sqlite";
import { postgresRows, sqliteRows } from "./stores/fleet-reads/queries";
import { visibleProject } from "./stores/initiative-access/policy";
import { requireActiveBranch } from "./stores/initiative-members/policy";
import { findSignedInMemberPostgres } from "./stores/member-lookup/postgres";
import { findSignedInMemberSqlite } from "./stores/member-lookup/sqlite";
import type { ProjectRosterEdits } from "./stores/project-members/contract";
import { projectRosterEditsPostgres } from "./stores/project-members/postgres";
import { projectRosterEditsSqlite } from "./stores/project-members/sqlite";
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
type Fetcher = (url: string, options: RequestInit) => Promise<Response>;
const tokenResult = Schema.decodeUnknownSync(
  Schema.Struct({ access_token: Schema.NonEmptyString }),
);
const chatResult = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, tenantId: Schema.String, chatType: Schema.String }),
);
const membersResult = Schema.decodeUnknownSync(
  Schema.Struct({
    value: Schema.Array(
      Schema.Struct({
        "@odata.type": Schema.String,
        userId: Schema.optional(Schema.NullOr(Schema.String)),
        tenantId: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
    "@odata.nextLink": Schema.optional(Schema.String),
  }),
);

/** Use the installation's app-only credentials exclusively for Graph. Never exchange a tab token. */
function graphMembership(
  { tenantId, audience, clientSecret, chatId }: typeof Installation.Type,
  request: Fetcher,
) {
  const tokenUrl = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`;
  const chatUrl = `https://graph.microsoft.com/v1.0/chats/${encodeURIComponent(chatId)}`;
  const membersUrl = new URL(chatUrl + "/members");
  return async (objectId: string, signal: AbortSignal) => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
    const read = async (url: string, init: RequestInit) => {
      const result = await request(url, { ...init, signal: deadline, redirect: "error" });
      if (result.status !== 200) throw new Error("Teams membership unavailable.");
      return result.json();
    };
    const token = tokenResult(
      await read(tokenUrl, {
        method: "POST",
        body: new URLSearchParams({
          client_id: audience,
          client_secret: clientSecret,
          grant_type: "client_credentials",
          scope: "https://graph.microsoft.com/.default",
        }),
      }),
    );
    const headers = { Authorization: "Bearer " + token.access_token };
    const chat = chatResult(await read(chatUrl, { headers }));
    if (chat.chatType !== "group" || chat.id !== chatId || chat.tenantId.toLowerCase() !== tenantId)
      return false;
    let page = membersUrl;
    for (let i = 0; i < 20; i++) {
      const data = membersResult(await read(page.href, { headers }));
      if (
        data.value.some(
          (person) =>
            person["@odata.type"] === "#microsoft.graph.aadUserConversationMember" &&
            person.userId?.toLowerCase() === objectId &&
            person.tenantId?.toLowerCase() === tenantId,
        )
      )
        return true;
      const next = data["@odata.nextLink"];
      if (!next) return false;
      page = new URL(next);
      // A paging URL must address this same collection before it receives a bearer.
      if (
        page.origin !== membersUrl.origin ||
        decodeURIComponent(page.pathname) !== decodeURIComponent(membersUrl.pathname) ||
        page.username ||
        page.password ||
        page.hash
      )
        break;
    }
    throw new Error("Unexpected Teams membership page.");
  };
}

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

const deny = () => Effect.fail(problem(403, "Teams project files are unavailable."));
function current(
  config: NonNullable<TeamsFilesConfig>,
  lookup: ReturnType<typeof findSignedInMemberPostgres>,
  roster: ProjectRosterEdits,
  ownership: FleetOwnershipReads,
  read: ReturnType<typeof postgresRows>,
  scope: SQL,
) {
  return Effect.gen(function* () {
    const { organisationId, officerId, fleetId, projectId, source } = config;
    const actor = (yield* lookup)?.member;
    if (!actor?.active || actor.agentRank || actor.organisationId !== organisationId)
      return yield* deny();
    const member = signedInAs(actor, source);
    const project = yield* roster.project(organisationId, projectId);
    if (
      !project?.initiativeId ||
      project.archivedAt ||
      !visibleProject(yield* roster.scopedPolicy(member), project)
    )
      return yield* deny();
    const fleets = yield* lockProjectFleetsWith(ownership, organisationId, projectId);
    if (!fleets.includes(fleetId)) return yield* deny();
    const branch = yield* roster.initiative(organisationId, project.initiativeId);
    if (!branch) return yield* deny();
    yield* requireActiveBranch(roster, organisationId, branch);
    const [officer] = yield* read(sql`
      select u.id from users u
      where u.organisation_id=${organisationId} and u.id=${officerId} and u.active
        and u.agent_rank='rearAdmiral' and u.agent_fleet_id=${fleetId} and u.agent_ship_id is null
        and not exists (select 1 from users other where other.organisation_id=u.organisation_id
          and other.agent_fleet_id=u.agent_fleet_id and other.active
          and other.agent_rank='rearAdmiral' and other.id<>u.id)
        and exists (select 1 from agent_credentials k where k.organisation_id=u.organisation_id
          and k.user_id=u.id and k.revoked_at is null and ${scope})`);
    if (!officer) return yield* deny();
    return { member, projectId, project: project.name };
  });
}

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
      return yield* deny();
    const account = { provider: "entra", externalOrganisation: config.tenantId, subject } as const;
    return yield* onBackend({
      postgres: (db) =>
        organisationTransaction(db, config.organisationId, (tx) =>
          current(
            config,
            findSignedInMemberPostgres(tx, account),
            projectRosterEditsPostgres(tx, false),
            fleetOwnershipPostgres(tx),
            postgresRows(tx),
            sql`'api'=any(k.scopes)`,
          ),
        ),
      sqlite: ({ db }) =>
        db.transaction((tx) =>
          current(
            config,
            findSignedInMemberSqlite(tx, account),
            projectRosterEditsSqlite(tx, Effect.void),
            fleetOwnershipSqlite(tx),
            sqliteRows(tx),
            sql`exists(select 1 from json_each(k.scopes) where value='api')`,
          ),
        ),
    });
  });
}
