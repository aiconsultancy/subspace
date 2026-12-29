import { type SQL, sql } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import type { Database } from "../db";
import { onBackend } from "../db/selected";
import * as sqlite from "../db/sqlite-schema";
import type { SqliteDatabase } from "../db/sqlite";
import {
  type Capabilities,
  type FleetAccessSpec,
  type FleetRole,
  type FleetServicesSpec,
  type InitialFleetGrants,
  hasAdmiralAccess,
  roleOrder,
  validGrant,
} from "../fleet-access-schema";
import { isAdministrator, type Member, requestRole } from "../identity";
import type { OpenCodeOfficer } from "../opencode-pairing-roster";
import { problem } from "../problems";
import { auditLogs } from "../schema";
import { publishAccessChangedPostgres } from "../updates/access-change";
import { auditInput, type AuditFields } from "./audit/contract";
import { postgresRows, type ReadRows, sqliteRows } from "./fleet-reads/queries";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;
type AuditActor = Member | { readonly organisationId: string };
type WriteStore = {
  readonly rows: ReadRows;
  readonly lock: SQL;
  readonly organisationLock: SQL;
  readonly changed: (organisationId: string) => Query<void>;
  readonly audit: (actor: AuditActor, fields: AuditFields, source?: "cli") => Query<void>;
};
type Postgres = (typeof Database)["Service"];
type Sqlite = Pick<SqliteDatabase, "all" | "insert">;
type DbBoolean = boolean | number;
type Actor = { readonly user: string } | { readonly device: string; readonly user?: string };
type GrantInput = Capabilities & { readonly subject: string };
type GrantUpdate = Omit<GrantInput, "officerCode"> & {
  readonly officerCode?: boolean;
  readonly version: number;
};
type Grant = GrantInput & { readonly role: FleetRole };

type FleetRoleRow = {
  organisation_id: string;
  role: Member["role"];
  token_role: Member["tokenRole"];
  all_members_observer: DbBoolean | null;
  fleet_role: FleetRole | null;
};

type AuthorityRow = FleetRoleRow & {
  pairing: DbBoolean | null;
  grant_providers: DbBoolean | null;
  grant_officer_code: DbBoolean | null;
  version: number | null;
  stargate_origin: string | null;
  agentsview_origin: string | null;
  officer_code: DbBoolean | null;
  service_providers: DbBoolean | null;
  opencode_roster: string | null;
};

const roleColumns = sql`f.organisation_id, u.role, u.token_role, a.all_members_observer,
  g.role AS fleet_role`;
const roleTables = sql`
  FROM fleets f
  JOIN users u ON u.organisation_id = f.organisation_id AND u.active = true AND u.agent_rank IS NULL
  LEFT JOIN fleet_access a ON a.fleet_id = f.id
  LEFT JOIN fleet_access_grants g ON g.fleet_id = f.id AND g.user_id = u.id`;

function mapFleetRole(row: FleetRoleRow) {
  return {
    organisationId: row.organisation_id,
    orgRole: row.role,
    tokenRole: row.token_role,
    allMembersObserver: Boolean(row.all_members_observer),
    role: row.fleet_role ?? (row.all_members_observer ? ("observer" as const) : null),
  };
}

function fleetAuditInput(actor: AuditActor, fields: AuditFields, source?: "cli") {
  return "id" in actor
    ? { ...auditInput(actor, fields), ...(source && { source }) }
    : {
        ...fields,
        organisationId: actor.organisationId,
        actorType: "integration" as const,
        actorDisplayName: "API host",
        source: "cli" as const,
      };
}

function postgresWriter(db: Postgres): WriteStore {
  return {
    rows: postgresRows(db),
    lock: sql`FOR UPDATE`,
    organisationLock: sql`FOR KEY SHARE`,
    changed: (organisationId) => publishAccessChangedPostgres(db, organisationId),
    audit: (member, fields, source) =>
      db
        .insert(auditLogs)
        .values(fleetAuditInput(member, fields, source))
        .pipe(Effect.asVoid),
  };
}

function sqliteWriter(
  db: Sqlite,
  changed: (organisationId: string) => Effect.Effect<void>,
): WriteStore {
  return {
    rows: sqliteRows(db),
    lock: sql``,
    organisationLock: sql``,
    changed,
    audit: (member, fields, source) =>
      db
        .insert(sqlite.auditLogs)
        .values(fleetAuditInput(member, fields, source))
        .pipe(Effect.asVoid),
  };
}

export function readAuthority(rows: ReadRows, fleetId: string, actor: Actor) {
  const credentialJoin =
    "device" in actor
      ? sql`JOIN agent_credentials d
            ON d.user_id = u.id AND d.organisation_id = u.organisation_id
            AND d.id = ${actor.device.toLowerCase()} AND d.revoked_at IS NULL`
      : sql``;
  const userFilter = actor.user ? sql`AND u.id = ${actor.user.toLowerCase()}` : sql``;
  return rows<AuthorityRow>(sql`
    SELECT ${roleColumns}, a.version,
      g.pairing, g.providers AS grant_providers, g.officer_code AS grant_officer_code,
      c.stargate_origin, c.agentsview_origin, c.officer_code,
      c.providers AS service_providers, c.opencode_roster
    ${roleTables}
    ${credentialJoin}
    LEFT JOIN fleet_service_catalogue c ON c.fleet_id = f.id
    WHERE f.id = ${fleetId.toLowerCase()} ${userFilter}
  `).pipe(
    Effect.map(
      ([row]) =>
        row && {
          ...mapFleetRole(row),
          version: row.version ?? 0,
          grant: {
            role: row.fleet_role,
            pairing: Boolean(row.pairing),
            providers: Boolean(row.grant_providers),
            officerCode: Boolean(row.grant_officer_code),
          },
          pairing: Boolean(row.pairing),
          providers: Boolean(row.grant_providers),
          officerCode: Boolean(row.grant_officer_code),
          services: {
            stargate: row.stargate_origin,
            agentsview: row.agentsview_origin,
            officerCode: Boolean(row.officer_code),
            providers: Boolean(row.service_providers),
            pairing: Boolean(
              row.officer_code && row.opencode_roster !== "[]" && row.opencode_roster,
            ),
          },
          roster: JSON.parse(row.opencode_roster ?? "[]") as readonly OpenCodeOfficer[],
        },
    ),
  );
}

/** Every gateway check joins the current fleet, active human, grant and optional device. */
export const fleetAuthority = (fleetId: string, actor: Actor) =>
  onBackend({
    postgres: (db) => readAuthority(postgresRows(db), fleetId, actor),
    sqlite: ({ db }) => readAuthority(sqliteRows(db), fleetId, actor),
  });

/** Inherit only the role. Device and service opt-ins always come from the personal grant. */
export function effectiveFleetRole(
  member: Member,
  access: ReturnType<typeof mapFleetRole>,
): FleetRole | null {
  if (member.agentRank || member.service || member.organisationId !== access.organisationId)
    return null;
  const role = requestRole(
    { role: access.orgRole, tokenRole: access.tokenRole },
    { roleSource: member.roleSource ?? "provisioned", tokenGrant: member.tokenGrant ?? null },
  );
  return isAdministrator(member) && role === "admin" ? "fleetAdmin" : access.role;
}

export function readMyFleets(read: ReadRows, member: Member) {
  return Effect.gen(function* () {
    if (member.agentRank) return { items: [] };
    const statement = sql`
      SELECT f.id, f.name, ${roleColumns}
      ${roleTables}
      WHERE f.organisation_id = ${member.organisationId} AND u.id = ${member.id}
      ORDER BY f.name, f.id`;
    type Row = FleetRoleRow & { id: string; name: string };
    const rows = yield* read<Row>(statement);
    const items = rows.flatMap((row) => {
      const { id, name, fleet_role: grant } = row;
      const role = effectiveFleetRole(member, mapFleetRole(row));
      return role ? [{ id, name, role, canMessage: hasAdmiralAccess({ role: grant }) }] : [];
    });
    return { items };
  });
}

export const listMyFleets = (member: Member) =>
  onBackend({
    postgres: (db) => readMyFleets(postgresRows(db), member),
    sqlite: ({ db }) => readMyFleets(sqliteRows(db), member),
  });

function eligiblePeople(rows: ReadRows, organisationId: string) {
  return rows<{ id: string; name: string }>(sql`
    SELECT id, display_name AS name FROM users
    WHERE organisation_id = ${organisationId} AND active = true AND agent_rank IS NULL
    ORDER BY display_name, id
  `);
}

const notFound = () => problem(404, "Fleet not found.");
function readFleetAccess(rows: ReadRows, member: Member, fleetId: string) {
  return Effect.gen(function* () {
    const access = yield* readAuthority(rows, fleetId, { user: member.id });
    if (!access || access.organisationId !== member.organisationId || member.agentRank)
      return yield* Effect.fail(notFound());
    const role = effectiveFleetRole(member, access);
    const manager = role === "fleetAdmin";
    const grants = manager
      ? (yield* rows<{
          subject: string;
          role: FleetRole;
          pairing: DbBoolean;
          providers: DbBoolean;
          officerCode: DbBoolean;
        }>(sql`
          SELECT user_id AS subject, role, pairing, providers, officer_code AS "officerCode" FROM fleet_access_grants
          WHERE fleet_id = ${fleetId.toLowerCase()} ORDER BY user_id
        `)).map((row): Grant => ({
          ...row,
          pairing: Boolean(row.pairing),
          providers: Boolean(row.providers),
          officerCode: Boolean(row.officerCode),
        }))
      : [];
    if (manager && access.allMembersObserver)
      grants.unshift({
        subject: "all",
        role: "observer",
        pairing: false,
        providers: false,
        officerCode: false,
      });
    return {
      version: access.version,
      role,
      pairing: access.pairing,
      providers: access.providers,
      officerCode: access.officerCode,
      canManage: manager,
      services: access.services,
      grants,
      people: manager ? yield* eligiblePeople(rows, member.organisationId) : [],
    };
  });
}

export const getFleetAccess = (member: Member, fleetId: string) =>
  onBackend({
    postgres: (db) => readFleetAccess(postgresRows(db), member, fleetId),
    sqlite: ({ db }) => readFleetAccess(sqliteRows(db), member, fleetId),
  });

function saveGrant(rows: ReadRows, organisationId: string, fleetId: string, input: GrantInput) {
  if (input.subject === "all")
    return rows(sql`
      UPDATE fleet_access SET all_members_observer = ${input.role === "observer"}
      WHERE fleet_id = ${fleetId} AND all_members_observer <> ${input.role === "observer"}
      RETURNING fleet_id
    `);
  if (input.role === null)
    return rows(sql`
      DELETE FROM fleet_access_grants WHERE fleet_id = ${fleetId} AND user_id = ${input.subject}
      RETURNING user_id
    `);
  return rows(sql`
    INSERT INTO fleet_access_grants (organisation_id, fleet_id, user_id, role, pairing, providers, officer_code)
    VALUES (${organisationId}, ${fleetId}, ${input.subject}, ${input.role}, ${input.pairing}, ${input.providers}, ${input.officerCode})
    ON CONFLICT (fleet_id, user_id) DO UPDATE SET
      role = excluded.role, pairing = excluded.pairing, providers = excluded.providers, officer_code = excluded.officer_code
    WHERE fleet_access_grants.role <> excluded.role OR fleet_access_grants.pairing <> excluded.pairing
      OR fleet_access_grants.providers <> excluded.providers
      OR fleet_access_grants.officer_code <> excluded.officer_code
    RETURNING user_id
  `);
}

const ensureAccess = (rows: ReadRows, fleetId: string) =>
  rows(sql`
  INSERT INTO fleet_access (fleet_id) VALUES (${fleetId}) ON CONFLICT (fleet_id) DO NOTHING
`);
const bumpVersion = (rows: ReadRows, fleetId: string, humanGrants = false) =>
  rows(sql`
  UPDATE fleet_access SET version = version + 1, grants_initialised = grants_initialised OR ${humanGrants}
  WHERE fleet_id = ${fleetId}
`);
const human = (rows: ReadRows, organisationId: string, userId: string) =>
  rows<{ id: string }>(sql`
  SELECT id FROM users
  WHERE organisation_id = ${organisationId} AND id = ${userId} AND active = true AND agent_rank IS NULL
`).pipe(Effect.map(([row]) => Boolean(row)));

function auditGrant(
  store: WriteStore,
  actor: AuditActor,
  fleetId: string,
  input: GrantInput,
  source?: "cli",
) {
  return store.audit(
    actor,
    {
      action: "fleetAccessChanged",
      entityType: "Fleet",
      entityId: fleetId,
      summary: "Changed access to the fleet.",
      changes: { ...input },
    },
    source,
  );
}

function lockFleet(store: WriteStore, fleetId: string, organisationId?: string) {
  return Effect.gen(function* () {
    // Match provisioning's organisation-then-fleet lock order. Later audit inserts
    // also take a foreign-key lock on the organisation.
    const scope = organisationId ? sql`AND o.id = ${organisationId}` : sql``;
    const [organisation] = yield* store.rows<{ id: string }>(sql`
      SELECT o.id FROM organisations o
      WHERE EXISTS (SELECT 1 FROM fleets f WHERE f.id = ${fleetId} AND f.organisation_id = o.id)
      ${scope} ${store.organisationLock}
    `);
    if (!organisation) return undefined;
    const [fleet] = yield* store.rows<{ organisation_id: string }>(sql`
      SELECT organisation_id FROM fleets
      WHERE id = ${fleetId} AND organisation_id = ${organisation.id} ${store.lock}
    `);
    return fleet;
  });
}

/** Pairing issue and redemption hold the same locks as grant and catalogue edits. */
export const withFleetAccessLock = <A, E, R>(fleetId: string, work: Effect.Effect<A, E, R>) =>
  onBackend({
    postgres: (db) =>
      db.transaction((tx) => lockFleet(postgresWriter(tx), fleetId).pipe(Effect.andThen(work))),
    sqlite: ({ db }) => db.transaction(() => work),
  });

// Preserve an omitted opt-in for older clients only while the person stays eligible.
function resolveOfficerCode(rows: ReadRows, fleetId: string, subject: string, input: GrantUpdate) {
  if (input.officerCode !== undefined) return Effect.succeed(input.officerCode);
  if (subject === "all" || !hasAdmiralAccess(input)) return Effect.succeed(false);
  return Effect.map(
    rows<{ officer_code: DbBoolean }>(sql`
    SELECT officer_code FROM fleet_access_grants WHERE fleet_id = ${fleetId} AND user_id = ${subject}
  `),
    ([existing]) => Boolean(existing?.officer_code),
  );
}

function update(store: WriteStore, actor: Member, rawFleetId: string, input: GrantUpdate) {
  return Effect.gen(function* () {
    const fleetId = rawFleetId.toLowerCase();
    const subject = input.subject.toLowerCase();
    const { rows } = store;
    const fleet = yield* lockFleet(store, fleetId, actor.organisationId);
    if (!fleet) return yield* Effect.fail(notFound());
    const access = yield* readAuthority(rows, fleetId, { user: actor.id });
    if (!access || actor.agentRank || effectiveFleetRole(actor, access) !== "fleetAdmin")
      return yield* Effect.fail(
        problem(403, "Fleet access management requires a fleet or organisation administrator."),
      );
    if (access.version !== input.version)
      return yield* Effect.fail(problem(409, "Fleet access changed.", access.version));
    const grant = {
      subject,
      role: input.role,
      pairing: input.pairing,
      providers: input.providers,
      officerCode: yield* resolveOfficerCode(rows, fleetId, subject, input),
    };
    if (!validGrant(subject, grant))
      return yield* Effect.fail(
        problem(
          400,
          "Only admirals and fleet administrators can receive additional permissions. All members can receive observer access.",
        ),
      );
    if (
      (subject === "all" && grant.role && !access.role) ||
      (subject === actor.id.toLowerCase() &&
        ((grant.role &&
          roleOrder[grant.role] > (access.grant.role ? roleOrder[access.grant.role] : 0)) ||
          (grant.pairing && !access.grant.pairing) ||
          (grant.officerCode && !access.grant.officerCode) ||
          (grant.providers && !access.grant.providers)))
    )
      return yield* Effect.fail(problem(403, "You cannot increase your own fleet access."));
    if (subject !== "all" && grant.role && !(yield* human(rows, actor.organisationId, subject)))
      return yield* Effect.fail(
        problem(404, "An active person in this organisation was not found."),
      );

    yield* ensureAccess(rows, fleetId);
    if ((yield* saveGrant(rows, actor.organisationId, fleetId, grant)).length) {
      if (subject !== "all" && !grant.pairing)
        yield* rows(
          sql`DELETE FROM opencode_fleet_pairings WHERE fleet_id = ${fleetId} AND user_id = ${subject}`,
        );
      yield* bumpVersion(rows, fleetId, true);
      yield* auditGrant(store, actor, fleetId, grant);
      yield* store.changed(actor.organisationId);
    }
    return yield* readFleetAccess(rows, actor, fleetId);
  });
}

export const updateFleetAccess = (member: Member, fleetId: string, input: GrantUpdate) =>
  onBackend({
    postgres: (db) => db.transaction((tx) => update(postgresWriter(tx), member, fleetId, input)),
    sqlite: ({ db, publishAccessChanged }) =>
      db.transaction((tx) =>
        update(sqliteWriter(tx, publishAccessChanged), member, fleetId, input),
      ),
  });

function saveServices(rows: ReadRows, fleetId: string, services: FleetServicesSpec) {
  return rows(sql`
    INSERT INTO fleet_service_catalogue (fleet_id, stargate_origin, agentsview_origin, officer_code, providers, opencode_roster)
    VALUES (${fleetId}, ${services.stargate ?? null}, ${services.agentsview ?? null},
      ${services.officerCode ?? false}, ${services.providers ?? false}, ${JSON.stringify(services.openCodeRoster ?? [])})
    ON CONFLICT (fleet_id) DO UPDATE SET
      stargate_origin = excluded.stargate_origin, agentsview_origin = excluded.agentsview_origin,
      officer_code = excluded.officer_code, providers = excluded.providers,
      opencode_roster = excluded.opencode_roster
    WHERE fleet_service_catalogue.stargate_origin IS DISTINCT FROM excluded.stargate_origin
      OR fleet_service_catalogue.agentsview_origin IS DISTINCT FROM excluded.agentsview_origin
      OR fleet_service_catalogue.officer_code <> excluded.officer_code
      OR fleet_service_catalogue.providers <> excluded.providers
      OR fleet_service_catalogue.opencode_roster <> excluded.opencode_roster
    RETURNING fleet_id
  `);
}

const reconcileServices = (
  store: WriteStore,
  actor: AuditActor,
  fleetId: string,
  services: FleetServicesSpec,
) =>
  Effect.gen(function* () {
    const { rows } = store;
    if (!(yield* saveServices(rows, fleetId, services)).length) return;
    yield* ensureAccess(rows, fleetId);
    yield* bumpVersion(rows, fleetId);
    // Changing the trusted catalogue invalidates previously issued desktop credentials.
    yield* rows(sql`DELETE FROM opencode_fleet_pairings WHERE fleet_id = ${fleetId}`);
    yield* store.audit(
      actor,
      {
        action: "fleetServicesChanged",
        entityType: "Fleet",
        entityId: fleetId,
        summary: "Reconciled the fleet service catalogue on the API host.",
        changes: {
          stargate: Boolean(services.stargate),
          agentsview: Boolean(services.agentsview),
          officerCode: Boolean(services.officerCode),
          providers: Boolean(services.providers),
          openCodeOfficers: services.openCodeRoster?.length ?? 0,
        },
      },
      "cli",
    );
    yield* store.changed(actor.organisationId);
  });

function setServices(store: WriteStore, fleetId: string, services: FleetServicesSpec) {
  return Effect.gen(function* () {
    const fleet = yield* lockFleet(store, fleetId);
    if (!fleet) return yield* Effect.fail(notFound());
    yield* reconcileServices(store, { organisationId: fleet.organisation_id }, fleetId, services);
    return { fleetId };
  });
}

/** Trusted host reconciliation addresses any registered fleet by its internal ID. */
export const replaceFleetServices = (id: string, services: FleetServicesSpec) =>
  onBackend({
    postgres: (db) =>
      db.transaction((tx) => setServices(postgresWriter(tx), id.toLowerCase(), services)),
    sqlite: ({ db, publishAccessChanged }) =>
      db.transaction((tx) =>
        setServices(sqliteWriter(tx, publishAccessChanged), id.toLowerCase(), services),
      ),
  });

function addStargateOrigin(
  store: WriteStore,
  actor: AuditActor,
  fleetId: string,
  origin: string,
  mode: "default" | "register",
) {
  return Effect.gen(function* () {
    const { rows } = store;
    const written = yield* rows(sql`
      INSERT INTO fleet_service_catalogue (fleet_id, stargate_origin) VALUES (${fleetId}, ${origin})
      ON CONFLICT (fleet_id) DO UPDATE SET stargate_origin = excluded.stargate_origin
      WHERE fleet_service_catalogue.stargate_origin IS NULL AND ${mode === "register"}
      RETURNING fleet_id
    `);
    if (!written.length) return false;
    // No existing service or entitlement changed. Other service sessions remain valid.
    yield* ensureAccess(rows, fleetId);
    yield* store.audit(
      actor,
      {
        action: "fleetServicesChanged",
        entityType: "Fleet",
        entityId: fleetId,
        summary: "Registered the Stargate read service on the API host.",
        changes: { stargate: true },
      },
      "cli",
    );
    yield* store.changed(actor.organisationId);
    return true;
  });
}

function registerStargate(store: WriteStore, fleetId: string, origin: string) {
  return Effect.gen(function* () {
    const fleet = yield* lockFleet(store, fleetId);
    if (!fleet) return yield* Effect.fail(notFound());
    const registered = yield* addStargateOrigin(
      store,
      { organisationId: fleet.organisation_id },
      fleetId,
      origin,
      "register",
    );
    if (!registered) {
      const [service] = yield* store.rows<{ stargate_origin: string }>(sql`
        SELECT stargate_origin FROM fleet_service_catalogue WHERE fleet_id = ${fleetId}
      `);
      if (service?.stargate_origin !== origin)
        return yield* Effect.fail(
          problem(409, "This fleet already has a different Stargate read origin."),
        );
    }
    return { fleetId, registered };
  });
}

/** Host-only additive registration keeps other services, grants and OpenCode pairings. */
export const registerStargateRead = (id: string, origin: string) =>
  onBackend({
    postgres: (db) =>
      db.transaction((tx) => registerStargate(postgresWriter(tx), id.toLowerCase(), origin)),
    sqlite: ({ db, publishAccessChanged }) =>
      db.transaction((tx) =>
        registerStargate(sqliteWriter(tx, publishAccessChanged), id.toLowerCase(), origin),
      ),
  });

function initialiseGrants(
  store: WriteStore,
  actor: AuditActor,
  fleetId: string,
  spec: InitialFleetGrants,
) {
  return Effect.gen(function* () {
    const { rows } = store;
    const recipients = [
      ...(spec.allMembersObserver ? [{ subject: "all", role: "observer" as const }] : []),
      ...(spec.grants ?? []),
    ];
    if (!recipients.length)
      return yield* Effect.fail(problem(400, "Supply at least one initial fleet grant."));

    yield* ensureAccess(rows, fleetId);
    const [existing] = yield* rows<{ used: DbBoolean; version: number }>(sql`
      SELECT grants_initialised OR all_members_observer OR EXISTS (
        SELECT 1 FROM fleet_access_grants WHERE fleet_id = ${fleetId}
      ) AS used, version FROM fleet_access WHERE fleet_id = ${fleetId}
    `);
    if (existing?.used)
      return yield* Effect.fail(
        problem(409, "Initial fleet access has already been established.", existing.version),
      );

    const subjects = new Set<string>();
    for (const recipient of recipients) {
      const subject = recipient.subject.toLowerCase();
      const grant = {
        subject,
        role: recipient.role,
        pairing: "pairing" in recipient && !!recipient.pairing,
        officerCode: "officerCode" in recipient && !!recipient.officerCode,
        providers: "providers" in recipient && !!recipient.providers,
      };
      if (subjects.has(subject) || !validGrant(subject, grant))
        return yield* Effect.fail(
          problem(
            400,
            "Initial fleet grants must have distinct recipients and valid capabilities.",
          ),
        );
      if (subject !== "all" && !(yield* human(rows, actor.organisationId, subject)))
        return yield* Effect.fail(
          problem(
            404,
            "An initial fleet grant references a person who is not active in this organisation.",
          ),
        );
      subjects.add(subject);
      yield* saveGrant(rows, actor.organisationId, fleetId, grant);
      yield* auditGrant(store, actor, fleetId, grant, "cli");
    }
    yield* bumpVersion(rows, fleetId, true);
    yield* store.changed(actor.organisationId);
  });
}

function bootstrapAccess(store: WriteStore, fleetId: string, spec: InitialFleetGrants) {
  return Effect.gen(function* () {
    const fleet = yield* lockFleet(store, fleetId);
    if (!fleet) return yield* Effect.fail(notFound());
    yield* initialiseGrants(store, { organisationId: fleet.organisation_id }, fleetId, spec);
    return { fleetId };
  });
}

/** Host-only import for an existing fleet, guarded by a marker that survives grant removal. */
export const bootstrapFleetAccess = (id: string, spec: InitialFleetGrants) =>
  onBackend({
    postgres: (db) =>
      db.transaction((tx) => bootstrapAccess(postgresWriter(tx), id.toLowerCase(), spec)),
    sqlite: ({ db, publishAccessChanged }) =>
      db.transaction((tx) =>
        bootstrapAccess(sqliteWriter(tx, publishAccessChanged), id.toLowerCase(), spec),
      ),
  });

function provisionAccess(
  store: WriteStore,
  owner: Member,
  fleetId: string,
  created: boolean,
  spec: FleetAccessSpec,
  stargateOrigin?: string,
) {
  return Effect.gen(function* () {
    if (spec.services) yield* reconcileServices(store, owner, fleetId, spec.services);
    else if (stargateOrigin)
      yield* addStargateOrigin(store, owner, fleetId, stargateOrigin, "default");
    if (!created || !(spec.bootstrapOwner || spec.allMembersObserver || spec.grants?.length))
      return;
    yield* initialiseGrants(store, owner, fleetId, {
      allMembersObserver: spec.allMembersObserver,
      grants: [
        ...(spec.bootstrapOwner ? [{ subject: owner.id, ...spec.bootstrapOwner }] : []),
        ...(spec.grants ?? []),
      ],
    });
  });
}

export const provisionFleetAccessPostgres = (
  db: Postgres,
  owner: Member,
  fleetId: string,
  created: boolean,
  spec: FleetAccessSpec,
  stargateOrigin?: string,
) => provisionAccess(postgresWriter(db), owner, fleetId, created, spec, stargateOrigin);
export const provisionFleetAccessSqlite = (
  db: Sqlite,
  changed: (organisationId: string) => Effect.Effect<void>,
  owner: Member,
  fleetId: string,
  created: boolean,
  spec: FleetAccessSpec,
  stargateOrigin?: string,
) => provisionAccess(sqliteWriter(db, changed), owner, fleetId, created, spec, stargateOrigin);
