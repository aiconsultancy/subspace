import { Effect } from "effect";
import type { CreateFleet, RenameShip, UpdateFleet } from "../../fleets";
import type { Member } from "../../identity";
import { problem, staleVersion, validationProblem } from "../../problems";
import { fleetReadDto, shipDto, type FleetRow } from "../fleet-reads/reads";
import { normaliseFleetApiUrl } from "./api-url";
import type { FleetChanges, FleetWriteStore, FleetWriteTransaction } from "./contract";

const duplicateFleet = "A fleet already has that slug.";
const duplicateShip = "A ship in this fleet already has that name.";
const shipChannelAdminOnly = "Setting a ship's channel requires organisation admin access.";

function normaliseFields<T extends { fleetApiUrl?: string | null; agentsViewUrl?: string | null }>(
  fields: T,
): T {
  const output = { ...fields };
  for (const field of ["fleetApiUrl", "agentsViewUrl"] as const) {
    const value = fields[field];
    if (typeof value === "string") output[field] = normaliseFleetApiUrl(value) ?? value;
  }
  return output;
}

function fleetResponse(store: FleetWriteStore, organisationId: string, row: FleetRow) {
  return Effect.map(store.loadFleets(organisationId, [row]), ([read]) => fleetReadDto(read!));
}

export const createFleetWith = (
  transact: FleetWriteTransaction,
  member: Member,
  payload: typeof CreateFleet.Type,
) =>
  Effect.gen(function* () {
    const create = yield* prepareFleetCreation(member, payload);
    return yield* transact((store) =>
      Effect.flatMap(create(store), (row) => fleetResponse(store, member.organisationId, row)),
    );
  });

export const prepareFleetCreation = (member: Member, payload: typeof CreateFleet.Type) =>
  Effect.gen(function* () {
    if (member.role !== "admin" || member.agentRank)
      return yield* Effect.fail(
        problem(403, "Fleet creation requires a human Subspace administrator."),
      );
    const fields = normaliseFields(payload);
    const { organisationId } = member;
    return (store: FleetWriteStore) =>
      Effect.gen(function* () {
        // Take the organisation lock before the insert, so a concurrent creator does not hold
        // its slug while waiting on a provisioning transaction.
        yield* store.lockOrganisation(organisationId);
        const row = yield* store.insertFleet({ ...fields, organisationId });
        if (!row) return yield* Effect.fail(problem(409, duplicateFleet));
        yield* store.accessChanged(organisationId);
        return row;
      });
  });

export const updateFleetWith = (
  transact: FleetWriteTransaction,
  member: Member,
  reference: string,
  payload: typeof UpdateFleet.Type,
) =>
  Effect.gen(function* () {
    const update = yield* prepareFleetUpdate(member, reference, payload);
    return yield* transact((store) =>
      Effect.flatMap(update(store), (row) => fleetResponse(store, member.organisationId, row)),
    );
  });

export const prepareFleetUpdate = (
  member: Member,
  reference: string,
  payload: typeof UpdateFleet.Type,
) =>
  Effect.gen(function* () {
    if (member.role !== "admin" || member.agentRank)
      return yield* Effect.fail(problem(403, "Fleet changes require organisation admin access."));
    const { version, ...given } = payload;
    const fields: FleetChanges = normaliseFields(given);
    if (!Object.keys(fields).length)
      return yield* Effect.fail(validationProblem("fleet", "Supply at least one fleet field."));
    const { organisationId } = member;
    return (store: FleetWriteStore) =>
      Effect.gen(function* () {
        const old = yield* store.findFleet(organisationId, reference, true);
        if (!old) return yield* Effect.fail(problem(404, "Fleet not found."));
        if (version !== undefined && version !== old.version)
          return yield* Effect.fail(staleVersion("fleet", old.version));
        if (Object.entries(fields).every(([key, value]) => old[key as keyof FleetRow] === value))
          return old;
        const row = yield* store.updateFleet(old.id, old.version, fields);
        if (!row) return yield* Effect.fail(problem(409, duplicateFleet));
        // A person's fleet list shows each fleet's name, and none of its other settings.
        if (row.name !== old.name) yield* store.accessChanged(organisationId);
        return row;
      });
  });

export const createShipWith = (
  transact: FleetWriteTransaction,
  member: Member,
  id: string,
  name: string,
  channel?: string | null,
) =>
  Effect.gen(function* () {
    if (member.agentRank)
      return yield* Effect.fail(problem(403, "Only humans may manage fleets and ships."));
    if (channel != null && member.role !== "admin")
      return yield* Effect.fail(problem(403, shipChannelAdminOnly));
    return yield* transact((store) =>
      Effect.gen(function* () {
        // The organisation's row first, as createFleet: see there.
        yield* store.lockOrganisation(member.organisationId);
        if (!(yield* store.fleetExists(member.organisationId, id)))
          return yield* Effect.fail(problem(404, "Fleet not found."));
        const ship = yield* store.insertShip({
          organisationId: member.organisationId,
          fleetId: id,
          name,
          channel,
        });
        if (!ship) return yield* Effect.fail(problem(409, duplicateShip));
        return shipDto(ship);
      }),
    );
  });

export const renameShipWith = (
  transact: FleetWriteTransaction,
  member: Member,
  id: string,
  payload: typeof RenameShip.Type,
) =>
  Effect.gen(function* () {
    if (member.agentRank)
      return yield* Effect.fail(problem(403, "Only humans may manage fleets and ships."));
    return yield* transact((store) =>
      Effect.gen(function* () {
        // A rename locks only its ship's row, not the organisation's, as PostgreSQL always has.
        const old = yield* store.lockShip(member.organisationId, id);
        if (!old) return yield* Effect.fail(problem(404, "Ship not found."));
        if (payload.version !== undefined && payload.version !== old.version)
          return yield* Effect.fail(staleVersion("ship", old.version));
        const channel = payload.channel === undefined ? old.channel : payload.channel;
        if (old.channel !== channel && member.role !== "admin")
          return yield* Effect.fail(problem(403, shipChannelAdminOnly));
        if (old.name === payload.name && old.channel === channel) return shipDto(old);
        const ship = yield* store.updateShip(member.organisationId, id, old.version, {
          name: payload.name,
          channel,
        });
        if (!ship) return yield* Effect.fail(problem(409, duplicateShip));
        return shipDto(ship);
      }),
    );
  });
