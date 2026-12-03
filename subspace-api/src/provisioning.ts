import { Effect, Schema } from "effect";
import { AgentName, IrcNick } from "./agents";
import { agentTokenAudience, authProviders, pairingAudience, reservedUsernames } from "./config";
import { type AuditFields } from "./audit";
import { Database } from "./db";
import { onBackend } from "./db/selected";
import { databaseSelection } from "./db/settings";
import { insertEnrolmentToken, maxEnrolmentChecks } from "./enrolment";
import { CreateFleet, IrcChannel, ShipName } from "./fleets";
import { SetRepos } from "./github";
import { type Member } from "./identity";
import { ensureOrganisation, ensureOwner, PairingOrganisationId } from "./pairing-owner";
import { auditLogs } from "./schema";
import { checkProjectsWith, reconcileInitiativeWith } from "./stores/provisioning-placement/policy";
import { provisioningPlacementPostgres } from "./stores/provisioning-placement/postgres";
import { agentEditsPostgres } from "./stores/agent-catalogue/postgres";
import { postgresRows, readFleetShips } from "./stores/fleet-reads/queries";
import { fleetWritesPostgres, runFleetWritesPostgres } from "./stores/fleet-writes/postgres";
import type { FleetProvisioningEdits } from "./stores/fleet-provisioning/contract";
import { provisionFleetWith, validateRoster } from "./stores/fleet-provisioning/policy";
import { provisionFleetSqlite } from "./stores/fleet-provisioning/sqlite";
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
  initiative: Schema.optional(Schema.Struct({ id: Uuid, adopt: Schema.optional(Schema.Boolean) })),
  repositories: Schema.optional(SetRepos.fields.repositories),
});

type Spec = typeof FleetProvisionSpec.Type;
type Db = (typeof Database)["Service"];
type Fleet = { organisationId: string; id: string; slug: string };

const audit = (tx: Db, organisationId: string, fields: AuditFields) =>
  tx.insert(auditLogs).values({
    ...fields,
    organisationId,
    actorType: "integration",
    actorId: null,
    actorDisplayName: "Fleet provisioning",
    source: "cli",
  });

function reconcileInitiative(tx: Db, owner: Member, fleet: Fleet, spec: Spec) {
  return reconcileInitiativeWith(provisioningPlacementPostgres(tx), owner, fleet, spec);
}

function checkProjects(tx: Db, organisationId: string, repositories: readonly string[]) {
  return checkProjectsWith(provisioningPlacementPostgres(tx), organisationId, repositories);
}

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
  return {
    organisation: (externalId) => ensureOrganisation(tx, externalId, "update"),
    owner: (organisationId, request) => ensureOwner(tx, organisationId, request),
    findFleet: (organisationId, slug) => fleets.findFleet(organisationId, slug, true),
    fleetWrites: runFleetWritesPostgres(tx),
    ships: (organisationId, fleetId) => readFleetShips(postgresRows(tx), organisationId, fleetId),
    agents: agentEditsPostgres(tx),
    initiative: (owner, fleet, spec) => reconcileInitiative(tx, owner, fleet, spec),
    projects: (organisationId, repositories) => checkProjects(tx, organisationId, repositories),
    grant: (input) => insertEnrolmentToken(tx, input),
    audit: (organisationId, fields) => Effect.asVoid(audit(tx, organisationId, fields)),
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
