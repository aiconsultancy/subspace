import { Effect, Schema } from "effect";
import { defaultEnrolmentLifetime } from "../../enrolment";
import { StargateReadOrigin, validateFleetServices } from "../../fleet-access-schema";
import { reconcileFleetOfficer } from "../agent-catalogue/policy";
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

function reconcileOfficerShip(
  edits: FleetProvisioningEdits,
  owner: Member,
  fleet: FleetRef,
  officer: RosterOfficer,
  existingShips: ReadonlyMap<string, Ship>,
) {
  return Effect.gen(function* () {
    if (officer.rank === "rearAdmiral") return undefined;
    const old = existingShips.get(lower(officer.ship));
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
    const existingShips = new Map(shipDtos(rows).map((ship) => [lower(ship.name), ship]));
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
        reconcileOfficerShip(edits, owner, fleet, officer, existingShips),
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
    return officers;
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
      // An administrator's grant's default: setup takes the grant before the installer runs, and on a new VM
      // the installer's packages, releases and builds come before the gateway enrols the officers.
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
      // Reported as auth:owner reports it: a rerun creates an owner only when none is left.
      ownerCreated: Boolean(registered),
      fleetId: fleet.id,
      initiativeId,
      officers,
      projects,
      grant,
    };
  }).pipe(Effect.provideService(ReservedUsernames, reserved));
