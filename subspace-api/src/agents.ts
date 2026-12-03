import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { Database } from "./db";
import { onBackend } from "./db/selected";
import { AgentRank, CurrentMember, type Member } from "./identity";
import { Version } from "./initiative-contract";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import type { OfficerFleet, OfficerShip } from "./stores/agent-catalogue/contract";
import * as catalogue from "./stores/agent-catalogue/policy";
import { agentEditsPostgres, agentReadsPostgres } from "./stores/agent-catalogue/postgres";
import { type AgentReadStore, getAgentWith, listAgentsWith } from "./stores/agent-catalogue/reads";
import { agentReadsSqlite } from "./stores/agent-catalogue/sqlite";
import type { AgentChange } from "./stores/agent-administration/contract";
import { changeAgentWith } from "./stores/agent-administration/policy";
import { agentAdministrationPostgres } from "./stores/agent-administration/postgres";
import { agentAdministrationSqlite } from "./stores/agent-administration/sqlite";
import { Line, Name, NullableString, PageQuery, pageOf, Timestamp, Uuid } from "./validation";

/**
 * The agent's IRC nick, which fleet IRC servers tie to the account of the
 * same name: a letter, then letters, digits, `-` or `_`, at most 32 in all,
 * the account names the IRC server's sign-in script accepts
 * (`subspace-irc/subspace-auth.sh`). Checked when a nick is set; a longer nick
 * saved before this rule stays as it is until it is changed.
 */
export const ircNickPattern = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/u;
export const IrcNick = Schema.String.check(
  Schema.isMaxLength(32),
  Schema.isPattern(ircNickPattern),
);
/** An agent's name: letters, digits and `-`, at most 64 characters, unique in its organisation. */
export const AgentName = Name.check(Schema.isMaxLength(64), Schema.isPattern(/^[A-Za-z0-9-]+$/u));
const Registration = Schema.Struct({
  name: AgentName,
  rank: AgentRank,
  fleet: Schema.optional(Schema.NullOr(Schema.String)),
  ship: Schema.optional(Schema.NullOr(Schema.String)),
  fleetId: Schema.optional(Schema.NullOr(Uuid)),
  shipId: Schema.optional(Schema.NullOr(Uuid)),
  defaultModel: Line(100),
  serviceTokenClientId: Line(200),
  ircNick: Schema.optional(Schema.NullOr(IrcNick)),
});
const Edit = Schema.Struct({ ...Registration.fields, version: Schema.optional(Version) });
const Lifecycle = Schema.Struct({ version: Schema.optional(Version) });
const Agent = Schema.Struct({
  userId: Uuid,
  name: Name,
  rank: AgentRank,
  fleet: Schema.String,
  ship: NullableString,
  fleetId: Schema.NullOr(Uuid),
  shipId: Schema.NullOr(Uuid),
  defaultModel: Line(120),
  serviceTokenClientId: Line(256),
  ircNick: Schema.NullOr(Schema.String),
  isActive: Schema.Boolean,
  deactivatedAt: Schema.NullOr(Timestamp),
  deactivatedByUserId: Schema.NullOr(Uuid),
  registeredByUserId: Uuid,
  version: Version,
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

const onAgentReads = <A, E, R>(
  member: Member,
  read: (reads: AgentReadStore) => Effect.Effect<A, E, R>,
) =>
  onBackend({
    postgres: (db) => read(agentReadsPostgres(db, member.organisationId)),
    sqlite: (db) => read(agentReadsSqlite(db, member.organisationId)),
  });

function listAgents(member: Member, query: { limit?: number; cursor?: string }) {
  return onAgentReads(member, (reads) => listAgentsWith(reads, query));
}

function getAgent(member: Member, id: string) {
  return onAgentReads(member, (reads) => getAgentWith(reads, id));
}

type Db = (typeof Database)["Service"];

/** Find the active officer of this name, fleet and rank, or refuse the conflicting registration. */
export const findFleetOfficer = (tx: Db, fleet: OfficerFleet, request: catalogue.OfficerIdentity) =>
  catalogue.findFleetOfficer(agentEditsPostgres(tx), fleet, request);

/** Refuses a name or IRC nick another record holds, with the rules of `catalogue.checkAgentNames`. */
export const checkAgentNames = (
  tx: Db,
  organisationId: string,
  registration: { subject: string; displayName: string; agentIrcNick?: string | null },
  old?: { id: string; displayName: string; agentIrcNick: string | null },
) => catalogue.checkAgentNames(agentEditsPostgres(tx), organisationId, registration, old);

/** Register a key-only officer without adding a credential. The caller holds the organisation lock. */
export const registerFleetOfficer = (
  tx: Db,
  fleet: OfficerFleet,
  ship: OfficerShip | undefined,
  request: catalogue.OfficerRegistration,
  registeredById: string,
) => catalogue.registerFleetOfficer(agentEditsPostgres(tx), fleet, ship, request, registeredById);

/**
 * Reconcile an officer's profile under the organisation lock. Check for a conflicting officer
 * before the caller's ship placement runs. Never move, reactivate or rebind an existing officer.
 */
export function reconcileFleetOfficer<E, R>(
  tx: Db,
  fleet: OfficerFleet,
  request: catalogue.OfficerRegistration & { ircNick: string },
  registeredById: string,
  placeShip: Effect.Effect<OfficerShip | undefined, E, R>,
) {
  return catalogue.reconcileFleetOfficer(
    agentEditsPostgres(tx),
    fleet,
    request,
    registeredById,
    placeShip,
  );
}

function changeAgent(member: Member, change: AgentChange, id?: string) {
  return onBackend({
    postgres: (db) => changeAgentWith(agentAdministrationPostgres(db), member, change, id),
    sqlite: (db, publish) =>
      changeAgentWith(agentAdministrationSqlite(db, publish), member, change, id),
  });
}

const params = { agentId: Uuid };
export const agentGroup = HttpApiGroup.make("agents")
  .add(
    HttpApiEndpoint.get("listAgents", "/agents", {
      query: PageQuery,
      success: pageOf(Agent),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("getAgent", "/agents/:agentId", {
      params,
      success: Agent,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("registerAgent", "/agents", {
      payload: Registration,
      success: Agent.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("editAgent", "/agents/:agentId", {
      params,
      payload: Edit,
      success: Agent,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("deactivateAgent", "/agents/:agentId/deactivate", {
      params,
      payload: Lifecycle,
      success: Agent,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("reactivateAgent", "/agents/:agentId/reactivate", {
      params,
      payload: Lifecycle,
      success: Agent,
      error: endpointErrors,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const agentHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof agentGroup>,
) =>
  handlers
    .handle("listAgents", ({ query }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => listAgents(member, query))),
    )
    .handle("getAgent", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => getAgent(member, params.agentId))),
    )
    .handle("registerAgent", ({ payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeAgent(member, { kind: "register", registration: payload }),
        ),
      ),
    )
    .handle("editAgent", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeAgent(
            member,
            { kind: "update", registration: payload, version: payload.version },
            params.agentId,
          ),
        ),
      ),
    )
    .handle("deactivateAgent", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeAgent(member, { kind: "deactivate", version: payload.version }, params.agentId),
        ),
      ),
    )
    .handle("reactivateAgent", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeAgent(member, { kind: "activate", version: payload.version }, params.agentId),
        ),
      ),
    );
