import { and, eq, inArray } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { AgentName, IrcNick } from "./agents";
import { agentTokenAudience, authProviders, pairingAudience, reservedUsernames } from "./config";
import { Database } from "./db";
import { onBackend } from "./db/selected";
import { databaseSelection } from "./db/settings";
import { insertEnrolmentToken, maxEnrolmentChecks } from "./enrolment";
import { FleetAccessSpec } from "./fleet-access-schema";
import { provisionFleetAccessPostgres } from "./stores/fleet-access";
import { CreateFleet, IrcChannel, ShipName } from "./fleets";
import { SetRepos } from "./github";
import { ensureOrganisation, ensureOwner, PairingOrganisationId } from "./pairing-owner";
import { checkProjectsWith, reconcileInitiativeWith } from "./stores/provisioning-placement/policy";
import { provisioningPlacementPostgres } from "./stores/provisioning-placement/postgres";
import { agentEditsPostgres } from "./stores/agent-catalogue/postgres";
import { postgresRows, readFleetShips } from "./stores/fleet-reads/queries";
import { fleetWritesPostgres, runFleetWritesPostgres } from "./stores/fleet-writes/postgres";
import type { FleetProvisioningEdits } from "./stores/fleet-provisioning/contract";
import { provisionFleetWith, validateRoster } from "./stores/fleet-provisioning/policy";
import { provisionFleetSqlite } from "./stores/fleet-provisioning/sqlite";
import { users } from "./schema";
import { Email, Line, Name, Uuid } from "./validation";

const officer = { name: AgentName, ircNick: IrcNick, model: Line(100) };
const fleetSpec = Schema.Struct({
  ...CreateFleet.fields,
  starbaseChannel: IrcChannel,
  commandChannel: IrcChannel,
});
export const FleetProvisionSpec = Schema.Struct({
  organisation: PairingOrganisationId,
  owner: Schema.optional(Schema.Struct({ name: Name, email: Schema.optional(Email) })),
  fleet: fleetSpec,
  rearAdmiral: Schema.Struct(officer),
  captains: Schema.Array(Schema.Struct({ ...officer, ship: ShipName, channel: IrcChannel })).check(
    Schema.isMaxLength(maxEnrolmentChecks - 1),
  ),
  fleetAccess: Schema.optional(FleetAccessSpec),
  initiative: Schema.optional(Schema.Struct({ id: Uuid, adopt: Schema.optional(Schema.Boolean) })),
  repositories: Schema.optional(SetRepos.fields.repositories),
  // When true, this fleet's active rear admiral and captains that the specification leaves out are deactivated.
  deactivateMissing: Schema.optional(Schema.Boolean),
});

type Spec = typeof FleetProvisionSpec.Type;
type Db = (typeof Database)["Service"];

/**
 * The API settings the provisioning command needs, checked as the API checks them before the
 * database is opened: pairing on, an agent token audience, a usable device token audience
 * (DEVICE_TOKEN_AUDIENCE, by default AGENT_TOKEN_AUDIENCE), reserved usernames and the database
 * selection. Throws an Error whose message names the setting, never its value, for the command to
 * print.
 */
export function provisioningConfiguration(env: NodeJS.ProcessEnv) {
  try {
    const providers = authProviders(env);
    if (!providers.has("pairing") || !agentTokenAudience(env))
      throw new Error("AUTH_PROVIDERS must include pairing and AGENT_TOKEN_AUDIENCE must be set");
    pairingAudience(env, providers);
    return { reserved: reservedUsernames(env), database: databaseSelection(env) };
  } catch (error) {
    throw new Error(
      `The API configuration is not usable for provisioning: ${error instanceof Error ? error.message : "unknown error"}.`,
    );
  }
}

function fleetProvisioningEditsPostgres(tx: Db): FleetProvisioningEdits {
  const fleets = fleetWritesPostgres(tx);
  const placement = provisioningPlacementPostgres(tx);
  return {
    organisation: (externalId) => ensureOrganisation(tx, externalId, "update"),
    owner: (organisationId, request) => ensureOwner(tx, organisationId, request),
    findFleet: (organisationId, slug) => fleets.findFleet(organisationId, slug, true),
    fleetWrites: runFleetWritesPostgres(tx),
    access: (owner, fleetId, created, spec, stargateOrigin) =>
      provisionFleetAccessPostgres(tx, owner, fleetId, created, spec, stargateOrigin),
    ships: (organisationId, fleetId) => readFleetShips(postgresRows(tx), organisationId, fleetId),
    agents: agentEditsPostgres(tx),
    fleetOfficers: (organisationId, fleetId) =>
      tx
        .select()
        .from(users)
        .where(
          and(
            eq(users.organisationId, organisationId),
            eq(users.agentFleetId, fleetId),
            inArray(users.agentRank, ["rearAdmiral", "captain"]),
            eq(users.active, true),
          ),
        ),
    initiative: (owner, fleet, spec) => reconcileInitiativeWith(placement, owner, fleet, spec),
    projects: (organisationId, repositories) =>
      checkProjectsWith(placement, organisationId, repositories),
    grant: (input) => insertEnrolmentToken(tx, input),
    audit: placement.audit,
  };
}

const provisionFleetPostgres = (db: Db, spec: Spec, reserved: ReadonlySet<string>) =>
  Effect.gen(function* () {
    yield* validateRoster(spec);
    return yield* db.transaction((tx) =>
      provisionFleetWith(fleetProvisioningEditsPostgres(tx), spec, reserved),
    );
  });

/** One transaction: a failed check must not leave a partially provisioned fleet or a usable grant. */
export const provisionFleet = (spec: Spec, reserved: ReadonlySet<string>) =>
  onBackend({
    postgres: (db) => provisionFleetPostgres(db, spec, reserved),
    sqlite: (activity) => provisionFleetSqlite(activity, spec, reserved),
  });
