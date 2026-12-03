import { Cause, Effect, Schema } from "effect";
import { onBackend } from "./db/selected";
import { AgentRank, type Member } from "./identity";
import { problem } from "./problems";
import {
  findFleetPagePostgres,
  findFleetReadPostgres,
  listFleetShipsPostgres,
} from "./stores/fleet-reads/postgres";
import {
  findFleetPageSqlite,
  findFleetReadSqlite,
  listFleetShipsSqlite,
} from "./stores/fleet-reads/sqlite";
import { fleetReadDto, fleetReadDtos, shipDto, shipDtos } from "./stores/fleet-reads/reads";
import {
  fleetApiUrlLimit,
  fleetApiUrlShape,
  normaliseFleetApiUrl,
} from "./stores/fleet-writes/api-url";
import type { FleetWriteTransaction } from "./stores/fleet-writes/contract";
import { runFleetWritesPostgres } from "./stores/fleet-writes/postgres";
import { runFleetWritesSqlite } from "./stores/fleet-writes/sqlite";
import {
  createFleetWith,
  createShipWith,
  renameShipWith,
  updateFleetWith,
} from "./stores/fleet-writes/policy";
import { Host, isUuid, Line, Name, Port, Slug, Timestamp, Uuid } from "./validation";

export { normaliseFleetApiUrl, shipDto };

const Version = Schema.Int.check(Schema.isGreaterThan(0));

const Websocket = Schema.String.check(
  Schema.isMaxLength(2048),
  Schema.isPattern(/^wss?:\/\/[^\s/@?#]+(?:[/?#][^\s]*)?$/u),
);
/**
 * An IRC channel name that the desktop joins as one channel: `#`, then no whitespace, commas,
 * colons or control characters, as the desktop's autojoin rule requires.
 */
export const IrcChannel = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^#[^\p{White_Space}\p{Cc},:]+$/u),
);
/**
 * The address of a fleet's Stargate Fleet API, which the desktop reads for the
 * fleet's live state. The desktop sends the fleet's token there, so plain
 * `http` is accepted only on loopback, such as the SSH tunnel's local end.
 */
export const FleetApiUrl = Schema.String.check(
  Schema.isMaxLength(fleetApiUrlLimit),
  Schema.isPattern(fleetApiUrlShape),
  Schema.makeFilter((value) => normaliseFleetApiUrl(value) !== undefined, {
    expected:
      "an absolute https URL, or http on localhost, 127.0.0.1 or [::1], without credentials, query or fragment",
  }),
);
const editable = {
  slug: Slug.check(Schema.makeFilter((slug) => !isUuid(slug), { expected: "a slug, not a UUID" })),
  name: Name,
  ircHost: Host,
  ircPort: Port,
  ircTls: Schema.Boolean,
  ircWebsocketUrl: Schema.optional(Schema.NullOr(Websocket)),
  vmHost: Schema.optional(Schema.NullOr(Host)),
  starbaseChannel: Schema.optional(Schema.NullOr(IrcChannel)),
  commandChannel: Schema.optional(Schema.NullOr(IrcChannel)),
  fleetApiUrl: Schema.optional(Schema.NullOr(FleetApiUrl)),
  agentsViewUrl: Schema.optional(Schema.NullOr(FleetApiUrl)),
};
export const CreateFleet = Schema.Struct(editable).annotate({
  parseOptions: { onExcessProperty: "error" },
});
export const UpdateFleet = Schema.Struct({
  slug: Schema.optional(editable.slug),
  name: Schema.optional(Name),
  ircHost: Schema.optional(Host),
  ircPort: Schema.optional(Port),
  ircTls: Schema.optional(Schema.Boolean),
  ircWebsocketUrl: editable.ircWebsocketUrl,
  vmHost: editable.vmHost,
  starbaseChannel: editable.starbaseChannel,
  commandChannel: editable.commandChannel,
  fleetApiUrl: editable.fleetApiUrl,
  agentsViewUrl: editable.agentsViewUrl,
  version: Schema.optional(Version),
});
export const ShipName = Line(64);
const ShipChannel = Schema.optional(Schema.NullOr(IrcChannel));
export const CreateShip = Schema.Struct({ name: ShipName, channel: ShipChannel });
export const RenameShip = Schema.Struct({
  name: ShipName,
  channel: ShipChannel,
  version: Schema.optional(Version),
});
export const Ship = Schema.Struct({
  id: Uuid,
  fleetId: Uuid,
  name: Schema.String,
  channel: Schema.NullOr(Schema.String),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  version: Version,
}).annotate({ identifier: "Ship" });
const FleetAgent = Schema.Struct({
  userId: Uuid,
  name: Schema.String,
  rank: AgentRank,
  shipId: Schema.NullOr(Uuid),
  ship: Schema.NullOr(Schema.String),
  ircNick: Schema.NullOr(Schema.String),
  shipChannel: Schema.NullOr(Schema.String),
  available: Schema.Boolean,
});
export const Fleet = Schema.Struct({
  id: Uuid,
  slug: Schema.String,
  name: Schema.String,
  ircHost: Schema.NullOr(Host),
  ircPort: Schema.NullOr(Port),
  ircTls: Schema.NullOr(Schema.Boolean),
  ircWebsocketUrl: Schema.NullOr(Websocket),
  vmHost: Schema.NullOr(Host),
  starbaseChannel: Schema.NullOr(Schema.String),
  commandChannel: Schema.NullOr(Schema.String),
  fleetApiUrl: Schema.NullOr(Schema.String),
  agentsViewUrl: Schema.NullOr(Schema.String),
  rearAdmiralName: Schema.NullOr(Schema.String),
  captainNames: Schema.Array(Schema.String),
  irc: Schema.Struct({
    host: Schema.NullOr(Host),
    port: Schema.NullOr(Port),
    tls: Schema.NullOr(Schema.Boolean),
    websocketUrl: Schema.NullOr(Websocket),
  }),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  version: Version,
  agents: Schema.Array(FleetAgent),
  ships: Schema.Array(
    Schema.Struct({ id: Uuid, name: Schema.String, channel: Schema.NullOr(Schema.String) }),
  ),
}).annotate({ identifier: "Fleet" });
export const FleetRef = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(80),
  Schema.isPattern(/^[^\0]*$/u),
);
export const FleetAssignment = Schema.Struct({ fleetId: Schema.NullOr(Uuid) });

export const listFleets = (member: Member, query: { limit?: number; cursor?: string }) =>
  Effect.map(
    onBackend({
      postgres: (db) =>
        findFleetPagePostgres(db, member.organisationId, query.limit ?? 50, query.cursor),
      sqlite: ({ db }) =>
        findFleetPageSqlite(db, member.organisationId, query.limit ?? 50, query.cursor),
    }),
    (page) => ({ items: [...fleetReadDtos(page.reads).values()], nextCursor: page.nextCursor }),
  );

export const getFleet = (member: Member, reference: string) =>
  Effect.flatMap(
    onBackend({
      postgres: (db) => findFleetReadPostgres(db, member.organisationId, reference),
      sqlite: ({ db }) => findFleetReadSqlite(db, member.organisationId, reference),
    }),
    (read) =>
      read ? Effect.succeed(fleetReadDto(read)) : Effect.fail(problem(404, "Fleet not found.")),
  );

/** Runs a fleet or ship write in the selected backend's write transaction. */
const fleetWrite = <A, E, R>(write: (transact: FleetWriteTransaction) => Effect.Effect<A, E, R>) =>
  onBackend({
    postgres: (db) => write(runFleetWritesPostgres(db)),
    sqlite: ({ db }) => write(runFleetWritesSqlite(db)),
  });

export const createFleet = (member: Member, payload: typeof CreateFleet.Type) =>
  fleetWrite((transact) => createFleetWith(transact, member, payload));

/**
 * Whether a database failure is a violation of `constraint`, however it is wrapped: in errors'
 * causes, or in an Effect cause, as a failed query's error carries it.
 */
export function hasConstraint(error: unknown, constraint: string): boolean {
  if (typeof error !== "object" || error === null) return false;
  if (Cause.isCause(error))
    return error.reasons.some(
      (reason) => Cause.isFailReason(reason) && hasConstraint(reason.error, constraint),
    );
  if ("constraint" in error && error.constraint === constraint) return true;
  return "cause" in error && hasConstraint(error.cause, constraint);
}

export const updateFleet = (member: Member, reference: string, payload: typeof UpdateFleet.Type) =>
  fleetWrite((transact) => updateFleetWith(transact, member, reference, payload));

export const listShips = (member: Member, id: string) =>
  Effect.gen(function* () {
    const rows = yield* onBackend({
      postgres: (db) => listFleetShipsPostgres(db, member.organisationId, id),
      sqlite: ({ db }) => listFleetShipsSqlite(db, member.organisationId, id),
    });
    if (rows === null) return yield* Effect.fail(problem(404, "Fleet not found."));
    return shipDtos(rows);
  });

export const createShip = (member: Member, id: string, name: string, channel?: string | null) =>
  fleetWrite((transact) => createShipWith(transact, member, id, name, channel));

export const renameShip = (member: Member, id: string, payload: typeof RenameShip.Type) =>
  fleetWrite((transact) => renameShipWith(transact, member, id, payload));
