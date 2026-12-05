import { Effect } from "effect";
import type { Member } from "../../identity";
import { problem } from "../../problems";
import { repositoryProjectReferencesWith } from "../github-read-settings/policy";
import { lockInitiativeFleetsWith, lockProjectFleetWith } from "../fleet-ownership/policy";
import { BootstrapRefused } from "../owner-bootstrap/policy";
import { assignFleetWith, createInitiativeWith } from "../initiative-writes/policy";
import type { ProvisioningPlacementStore } from "./contract";

type Fleet = { readonly organisationId: string; readonly id: string };
type InitiativeSpec = {
  readonly fleet: { readonly name: string; readonly starbaseChannel: string };
  readonly initiative?: { readonly id: string; readonly adopt?: boolean | undefined } | undefined;
};

function selectInitiativeWith(
  store: ProvisioningPlacementStore,
  fleet: Fleet,
  spec: InitiativeSpec,
) {
  return Effect.gen(function* () {
    if (spec.initiative) {
      const [row] = yield* store.placements(fleet.organisationId, { id: spec.initiative.id });
      if (!row) return yield* Effect.fail(problem(404, "Initiative not found."));
      if (row.archived)
        return yield* Effect.fail(
          new BootstrapRefused("Unarchive the initiative branch before provisioning."),
        );
      return row.id;
    }
    const matches = yield* store.placements(fleet.organisationId, { name: spec.fleet.name });
    const active = matches.filter((row) => !row.archived);
    const several = (rows: readonly unknown[], detail: string) =>
      rows.length > 1
        ? Effect.fail(new BootstrapRefused(`${detail} Supply the intended initiative ID.`))
        : Effect.void;
    const assigned = yield* Effect.filter(active, (row) =>
      Effect.map(lockInitiativeFleetsWith(store.ownership, fleet.organisationId, row.id), (ids) =>
        ids.includes(fleet.id),
      ),
    );
    yield* several(assigned, "Several initiatives match.");
    if (assigned.length) return assigned[0]!.id;
    // None of this name on the fleet: the fleet's own initiative, so a renamed fleet keeps it rather
    // than gaining a second one, else an unassigned one of this name.
    const own = (yield* store.placements(fleet.organisationId, { fleetId: fleet.id })).filter(
      (row) => !row.archived,
    );
    yield* several(own, "Several initiatives belong to this fleet and none has its name.");
    if (own.length) return own[0]!.id;
    const unassigned = active.filter((row) => row.fleetId === null);
    yield* several(unassigned, "Several initiatives match.");
    return unassigned[0]?.id;
  });
}

export function reconcileInitiativeWith(
  store: ProvisioningPlacementStore,
  owner: Member,
  fleet: Fleet,
  spec: InitiativeSpec,
) {
  return Effect.gen(function* () {
    const id = yield* selectInitiativeWith(store, fleet, spec);
    const initiativeId =
      id ??
      (yield* createInitiativeWith(store.initiatives, owner, {
        name: spec.fleet.name,
        ownerId: owner.id,
        status: "active",
        description: `Work for the ${spec.fleet.name} fleet. Talk to the rear admiral in ${spec.fleet.starbaseChannel}.`,
        channelConfiguration: { memberUserIds: [owner.id] },
      })).id;
    const assigned = yield* lockInitiativeFleetsWith(
      store.ownership,
      fleet.organisationId,
      initiativeId,
    );
    if (assigned.includes(fleet.id)) return initiativeId;
    if (assigned.length > 0 && !spec.initiative?.adopt)
      return yield* Effect.fail(
        new BootstrapRefused(
          "This initiative is assigned to another fleet. Explicitly adopt it to join it.",
        ),
      );
    const initiative = yield* store.initiatives.transaction(
      (edits) => edits.read(owner, initiativeId),
      fleet.organisationId,
    );
    yield* assignFleetWith(store.initiatives, owner, initiativeId, {
      fleetIds: [...assigned, fleet.id],
      version: initiative.version,
    });
    yield* store.audit(fleet.organisationId, {
      action: id ? "initiativeFleetAssigned" : "fleetInitiativeCreated",
      entityType: "Initiative",
      entityId: initiativeId,
      summary: id
        ? "Assigned an initiative on the API host."
        : "Created the fleet initiative on the API host.",
      changes: { fleetId: fleet.id, previousFleetId: assigned[0] ?? null },
    });
    return initiativeId;
  });
}

export function checkProjectsWith(
  store: ProvisioningPlacementStore,
  organisationId: string,
  repositories: readonly string[],
) {
  return Effect.gen(function* () {
    const references = yield* repositoryProjectReferencesWith(
      store.github,
      organisationId,
      repositories,
    );
    const checks = [];
    // The project and its tenant-FK ancestry stay locked throughout this read-only loop.
    const owners = new Map<string, string | null>();
    for (const project of references) {
      let fleetId = owners.get(project.id);
      if (fleetId === undefined) {
        fleetId = yield* lockProjectFleetWith(store.ownership, organisationId, project.id);
        owners.set(project.id, fleetId);
      }
      checks.push({ ...project, fleetId });
    }
    return checks;
  });
}
