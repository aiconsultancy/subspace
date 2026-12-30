import { Effect, Schema } from "effect";
import { defaultEnrolmentLifetime } from "../../enrolment";
import { StargateReadOrigin, validateFleetServices } from "../../fleet-access-schema";
import { reconcileFleetOfficer, updateRegistration } from "../agent-catalogue/policy";
import type { Member } from "../../identity";
import { problem } from "../../problems";
import { ReservedUsernames } from "../../usernames";
import { shipDto, shipDtos } from "../fleet-reads/reads";
import {
  createShipWith,
  prepareFleetCreation,
  prepareFleetUpdate,
  renameShipWith,
} from "../fleet-writes/policy";
import { BootstrapRefused } from "../owner-bootstrap/policy";
import type { FleetProvisionInput, FleetProvisioningEdits, FleetRef } from "./contract";

type Ship = ReturnType<typeof shipDto>;
type RosterOfficer =
  | (FleetProvisionInput["rearAdmiral"] & { rank: "rearAdmiral" })
  | (FleetProvisionInput["captains"][number] & { rank: "captain" });

const lower = (value: string) => value.toLowerCase();
const isStargateReadOrigin = Schema.is(StargateReadOrigin);

export function validateRoster(spec: FleetProvisionInput) {
  const officers = [spec.rearAdmiral, ...spec.captains];
  const channels = [
    spec.fleet.starbaseChannel,
    spec.fleet.commandChannel,
    ...spec.captains.map((c) => c.channel),
  ];
  for (const [label, values] of [
    ["Officer names", officers.map((o) => o.name)],
    ["IRC nicks", officers.map((o) => o.ircNick)],
    ["Ship names", spec.captains.map((o) => o.ship)],
    ["IRC channels", channels],
  ] as const) {
    if (new Set(values.map(lower)).size !== values.length)
      return Effect.fail(new BootstrapRefused(`${label} must differ, ignoring case.`));
  }
  const services = spec.fleetAccess?.services;
  return services
    ? Effect.try({
        try: () => validateFleetServices(services),
        catch: (error) =>
          new BootstrapRefused(error instanceof Error ? error.message : "Invalid fleet services."),
      })
    : Effect.void;
}

function reconcileFleet(
  edits: FleetProvisioningEdits,
  owner: Member,
  spec: FleetProvisionInput["fleet"],
) {
  return Effect.gen(function* () {
    const { organisationId } = owner;
    const old = yield* edits.findFleet(organisationId, spec.slug);
    const save = yield* old
      ? prepareFleetUpdate(owner, old.id, { ...spec, version: old.version })
      : prepareFleetCreation(owner, spec);
    const saved = yield* edits.fleetWrites(save);
    if (!old || saved.version !== old.version)
      yield* edits.audit(organisationId, {
        action: old ? "fleetUpdated" : "fleetCreated",
        entityType: "Fleet",
        entityId: saved.id,
        summary: "Reconciled the fleet on the API host.",
        changes: { slug: saved.slug, version: saved.version },
      });
    return { id: saved.id, slug: saved.slug, organisationId, created: !old };
  });
}

/**
 * Which existing ship each captain takes, decided before anything is written: the ship named as
 * the specification names it, as before, unless no ship has that name; then the captain's current
 * ship, which takes the new name, so a rename keeps one ship record. Captains who swap ship names
 * swap ships. A ship two captains would take, one by its current name and one renaming it, is
 * refused before anything is written.
 */
function planShips(
  edits: FleetProvisioningEdits,
  fleet: FleetRef,
  captains: readonly FleetProvisionInput["captains"][number][],
  ships: readonly Ship[],
) {
  return Effect.gen(function* () {
    const byName = new Map(ships.map((ship) => [lower(ship.name), ship]));
    const byId = new Map(ships.map((ship) => [ship.id, ship]));
    const current = new Map<string, Ship>();
    for (const captain of captains) {
      const held = yield* edits.agents.agentNamed(fleet.organisationId, captain.name);
      const agent = held?.agent;
      const ship =
        agent?.active && agent.agentFleetId === fleet.id && agent.agentRank === "captain"
          ? byId.get(agent.agentShipId ?? "")
          : undefined;
      if (ship) current.set(captain.name, ship);
    }
    const plan = new Map(
      captains.map((captain) => [
        captain.name,
        byName.get(lower(captain.ship)) ?? current.get(captain.name),
      ]),
    );
    // Two captains can meet at one ship only when one keeps a name the other's ship gives up.
    const taken = new Map<string, string>();
    for (const captain of captains) {
      const ship = plan.get(captain.name);
      if (!ship) continue;
      const other = taken.get(ship.id);
      if (other)
        return yield* Effect.fail(
          new BootstrapRefused(
            `Captains ${other} and ${captain.name} would both take ship ${ship.name}: rename it in a run of its own first.`,
          ),
        );
      taken.set(ship.id, captain.name);
    }
    return plan;
  });
}

function reconcileOfficerShip(
  edits: FleetProvisioningEdits,
  owner: Member,
  fleet: FleetRef,
  officer: RosterOfficer,
  plan: ReadonlyMap<string, Ship | undefined>,
) {
  return Effect.gen(function* () {
    if (officer.rank === "rearAdmiral") return undefined;
    const old = plan.get(officer.name);
    const ship = yield* old
      ? renameShipWith(edits.fleetWrites, owner, old.id, {
          name: officer.ship,
          channel: officer.channel,
          version: old.version,
        })
      : createShipWith(edits.fleetWrites, owner, fleet.id, officer.ship, officer.channel);
    if (!old || old.version !== ship.version)
      yield* edits.audit(fleet.organisationId, {
        action: old ? "shipUpdated" : "shipCreated",
        entityType: "Ship",
        entityId: ship.id,
        summary: "Reconciled a ship on the API host.",
        changes: { fleetId: fleet.id, version: ship.version },
      });
    return ship;
  });
}

function reconcileRoster(
  edits: FleetProvisioningEdits,
  owner: Member,
  fleet: FleetRef,
  spec: FleetProvisionInput,
) {
  return Effect.gen(function* () {
    const rows = yield* edits.ships(fleet.organisationId, fleet.id);
    if (rows === null) return yield* Effect.fail(problem(404, "Fleet not found."));
    const ships = shipDtos(rows);
    const plan = yield* planShips(edits, fleet, spec.captains, ships);
    const roster: RosterOfficer[] = [
      { ...spec.rearAdmiral, rank: "rearAdmiral" },
      ...spec.captains.map((captain) => ({ ...captain, rank: "captain" as const })),
    ];
    const officers = [];
    for (const officer of roster) {
      const { id, shipId, outcome } = yield* reconcileFleetOfficer(
        edits.agents,
        fleet,
        officer,
        owner.id,
        reconcileOfficerShip(edits, owner, fleet, officer, plan),
      );
      if (outcome !== "unchanged")
        yield* edits.audit(fleet.organisationId, {
          action: outcome === "created" ? "agentRegistered" : "agentUpdated",
          entityType: "Agent",
          entityId: id,
          summary: "Reconciled an officer on the API host.",
          changes: { fleetId: fleet.id, rank: officer.rank, shipId },
        });
      officers.push({ name: officer.name, id, shipId });
    }
    if (spec.deactivateMissing) yield* deactivateMissing(edits, owner, fleet, officers, ships);
    return officers.map(({ name, id }) => ({ name, id }));
  });
}

/**
 * With deactivateMissing: deactivate the fleet's active rear admirals and captains that the roster
 * left out, as an administrator's deactivation does (their key credentials stay, refused while the
 * agent is inactive), and clear the channel of each ship whose captain left and that no officer on
 * the roster took. Nothing outside this fleet's officers is read or written.
 */
function deactivateMissing(
  edits: FleetProvisioningEdits,
  owner: Member,
  fleet: FleetRef,
  kept: readonly { id: string; shipId: string | null }[],
  ships: readonly Ship[],
) {
  return Effect.gen(function* () {
    const keptIds = new Set(kept.map((officer) => officer.id));
    const usedShips = new Set(kept.map((officer) => officer.shipId));
    for (const agent of yield* edits.fleetOfficers(fleet.organisationId, fleet.id)) {
      if (keptIds.has(agent.id)) continue;
      yield* updateRegistration(edits.agents, agent, {
        active: false,
        deactivatedAt: new Date(),
        deactivatedById: owner.id,
      });
      yield* edits.audit(fleet.organisationId, {
        action: "agentDeactivated",
        entityType: "Agent",
        entityId: agent.id,
        summary: "Deactivated an officer the fleet's roster no longer has, on the API host.",
        changes: { fleetId: fleet.id, rank: agent.agentRank, active: false },
      });
      const ship = ships.find((row) => row.id === agent.agentShipId);
      if (!ship || usedShips.has(ship.id) || ship.channel === null) continue;
      usedShips.add(ship.id);
      const cleared = yield* renameShipWith(edits.fleetWrites, owner, ship.id, {
        name: ship.name,
        channel: null,
        version: ship.version,
      });
      yield* edits.audit(fleet.organisationId, {
        action: "shipUpdated",
        entityType: "Ship",
        entityId: ship.id,
        summary: "Cleared the channel of a ship whose captain left the roster, on the API host.",
        changes: { fleetId: fleet.id, version: cleared.version, channel: null },
      });
    }
  });
}

/**
 * One fleet provisioning transaction, in the order every backend shares: the organisation locked
 * first, then the owner, fleet, officers, initiative and repositories, then the grant. A failure
 * anywhere ends the caller's transaction, so nothing above is kept.
 */
export const provisionFleetWith = (
  edits: FleetProvisioningEdits,
  spec: FleetProvisionInput,
  reserved: ReadonlySet<string>,
) =>
  Effect.gen(function* () {
    // The organisation's row FOR UPDATE first: initiative writes need that mode, and taking it later
    // would upgrade a lock while this transaction holds fleet, ship and officer rows.
    const organisation = yield* edits.organisation(spec.organisation);
    const { owner, registered } = yield* edits.owner(organisation.id, {
      command: "auth:provision-fleet",
      displayName: spec.owner?.name,
      email: spec.owner?.email,
      reserved,
    });
    if (registered) yield* edits.audit(organisation.id, registered);
    const fleet = yield* reconcileFleet(edits, owner, spec.fleet);
    // Only the root command's explicit input is trusted as a managed origin. Fleet rows can be edited over HTTP.
    const { fleetApiUrl } = spec.fleet;
    const stargateOrigin = isStargateReadOrigin(fleetApiUrl) ? fleetApiUrl : undefined;
    if (spec.fleetAccess || stargateOrigin)
      yield* edits.access(owner, fleet.id, fleet.created, spec.fleetAccess ?? {}, stargateOrigin);
    const officers = yield* reconcileRoster(edits, owner, fleet, spec);
    const initiativeId = yield* edits.initiative(owner, fleet, spec);
    const projects = yield* edits.projects(organisation.id, spec.repositories ?? []);
    const grant = yield* edits.grant({
      organisationId: organisation.id,
      fleetId: fleet.id,
      createdById: owner.id,
      // Setup takes the grant before the installer runs, which can take more than ten minutes.
      lifetime: defaultEnrolmentLifetime,
      maxUses: officers.length,
    });
    yield* edits.audit(organisation.id, {
      action: "enrolmentTokenCreated",
      entityType: "EnrolmentToken",
      entityId: grant.id,
      summary: "Issued a fleet enrolment grant on the API host.",
      changes: { fleetId: fleet.id, expiresAt: grant.expiresAt, maxUses: grant.maxUses },
    });
    return {
      organisationId: organisation.id,
      ownerId: owner.id,
      // The username the API allocated the owner: the officers take orders from this account.
      ownerUsername: owner.username,
      // Reported as auth:owner reports it: a rerun creates an owner only when none is left.
      ownerCreated: Boolean(registered),
      fleetId: fleet.id,
      initiativeId,
      officers,
      projects,
      grant,
    };
  }).pipe(Effect.provideService(ReservedUsernames, reserved));
