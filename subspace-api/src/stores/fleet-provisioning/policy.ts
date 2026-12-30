import { Effect, Schema } from "effect";
import { defaultEnrolmentLifetime } from "../../enrolment";
import { StargateReadOrigin, validateFleetServices } from "../../fleet-access-schema";
import type { AgentRow } from "../agent-catalogue/contract";
import {
  activityFields,
  reconcileFleetOfficer,
  updateRegistration,
} from "../agent-catalogue/policy";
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
 * The roster's plan, from the fleet's active officers as they were before the run:
 * - `shipOf`, each captain's existing ship. A captain takes the ship its specification names.
 *   When no ship has that name, it renames its current ship, so a renamed ship keeps its record,
 *   unless a listed captain names that ship, an earlier captain took it, or an officer who is not
 *   listed and stays (without deactivateMissing) also holds it; a captain with no entry gets a new
 *   ship.
 * - `left`, the officers the specification leaves out.
 * - `vacated`, with deactivateMissing, each ship with a channel that no listed captain takes and
 *   that an active officer had before the run or whose channel is a listed captain's, such as a
 *   duplicate an earlier rename left. Every other ship without a captain is left alone.
 */
function planRoster(
  before: readonly AgentRow[],
  spec: FleetProvisionInput,
  ships: readonly Ship[],
) {
  const byName = new Map(ships.map((ship) => [lower(ship.name), ship]));
  const byId = new Map(ships.map((ship) => [ship.id, ship]));
  const listed = new Set([spec.rearAdmiral, ...spec.captains].map((o) => lower(o.name)));
  const left = before.filter((officer) => !listed.has(lower(officer.displayName)));
  const current = new Map(
    before
      .filter((officer) => officer.agentRank === "captain" && officer.agentShipId)
      .map((officer) => [lower(officer.displayName), byId.get(officer.agentShipId!)]),
  );
  const heldByStaying = new Set(
    spec.deactivateMissing ? [] : left.flatMap((officer) => officer.agentShipId ?? []),
  );
  const taken = new Set(spec.captains.flatMap((c) => byName.get(lower(c.ship))?.id ?? []));
  const shipOf = new Map<string, Ship>();
  for (const captain of spec.captains) {
    const mine = current.get(lower(captain.name));
    const ship =
      byName.get(lower(captain.ship)) ??
      (mine && !taken.has(mine.id) && !heldByStaying.has(mine.id) ? mine : undefined);
    if (!ship) continue;
    taken.add(ship.id);
    shipOf.set(captain.name, ship);
  }
  const held = new Set(before.map((officer) => officer.agentShipId));
  const channels = new Set(spec.captains.map((captain) => lower(captain.channel)));
  const vacated = spec.deactivateMissing
    ? ships.filter(
        (ship) =>
          !taken.has(ship.id) &&
          ship.channel !== null &&
          (held.has(ship.id) || channels.has(lower(ship.channel))),
      )
    : [];
  return { shipOf, left, vacated };
}

function reconcileOfficerShip(
  edits: FleetProvisioningEdits,
  owner: Member,
  fleet: FleetRef,
  officer: RosterOfficer,
  shipOf: ReadonlyMap<string, Ship>,
) {
  return Effect.gen(function* () {
    if (officer.rank === "rearAdmiral") return undefined;
    const old = shipOf.get(officer.name);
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
    const before = yield* edits.agents.fleetOfficers(fleet.organisationId, fleet.id);
    const { shipOf, left, vacated } = planRoster(before, spec, ships);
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
        reconcileOfficerShip(edits, owner, fleet, officer, shipOf),
      );
      if (outcome !== "unchanged")
        yield* edits.audit(fleet.organisationId, {
          action: outcome === "created" ? "agentRegistered" : "agentUpdated",
          entityType: "Agent",
          entityId: id,
          summary: "Reconciled an officer on the API host.",
          changes: { fleetId: fleet.id, rank: officer.rank, shipId },
        });
      officers.push({ name: officer.name, id });
    }
    if (spec.deactivateMissing) yield* deactivateMissing(edits, owner, fleet, left, vacated);
    return officers;
  });
}

/**
 * With deactivateMissing: deactivate the officers the roster left out, setting what the deactivate
 * route sets, and clear the channel of each vacated ship (planRoster). Only this fleet's officers
 * and ships are changed.
 */
function deactivateMissing(
  edits: FleetProvisioningEdits,
  owner: Member,
  fleet: FleetRef,
  left: readonly AgentRow[],
  vacated: readonly Ship[],
) {
  return Effect.gen(function* () {
    for (const agent of left) {
      yield* updateRegistration(edits.agents, agent, activityFields(false, owner.id));
      yield* edits.audit(fleet.organisationId, {
        action: "agentDeactivated",
        entityType: "Agent",
        entityId: agent.id,
        summary: "Deactivated an officer the fleet's roster no longer has, on the API host.",
        changes: { fleetId: fleet.id, rank: agent.agentRank, active: false },
      });
    }
    for (const ship of vacated) {
      const cleared = yield* renameShipWith(edits.fleetWrites, owner, ship.id, {
        name: ship.name,
        channel: null,
        version: ship.version,
      });
      yield* edits.audit(fleet.organisationId, {
        action: "shipUpdated",
        entityType: "Ship",
        entityId: ship.id,
        summary: "Cleared the channel of a ship the fleet's roster vacated, on the API host.",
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
      // The owner's username, as the API allocated it.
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
