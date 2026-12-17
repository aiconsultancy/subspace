import { type SQL, sql } from "drizzle-orm";
import { Effect } from "effect";
import { onBackend } from "../db/selected";

type PairingRow = { id: string; device_id: string; user_id: string; server_grants: string | null };

function execute<Row extends Record<string, unknown>>(statement: SQL) {
  return onBackend({
    postgres: (db) => db.execute<Row>(statement, "objects"),
    sqlite: ({ db }) => db.all<Row>(statement),
  });
}

export function saveOpenCodeInvite(row: {
  id: string;
  fleetId: string;
  userId: string;
  deviceId: string;
  codeDigest: string;
  expiresAt: number;
}) {
  return execute(sql`
    INSERT INTO opencode_fleet_pairings (id, fleet_id, user_id, device_id, code_digest, invite_expires_at)
    VALUES (${row.id}, ${row.fleetId}, ${row.userId}, ${row.deviceId}, ${row.codeDigest}, ${row.expiresAt})
    RETURNING id
  `);
}

const pending = (fleet: string, digest: string, now: number) => sql`
  fleet_id = ${fleet} AND code_digest = ${digest}
    AND invite_expires_at > ${now} AND access_expires_at IS NULL
`;

export function pendingOpenCodeInvite(fleet: string, digest: string, now: number) {
  return execute<PairingRow>(sql`
    SELECT id, device_id, user_id, server_grants FROM opencode_fleet_pairings WHERE ${pending(fleet, digest, now)}
  `).pipe(Effect.map(([row]) => row));
}

export function consumeOpenCodeInvite(
  fleet: string,
  digest: string,
  now: number,
  expiry: number,
  grants: string,
) {
  return execute(sql`
    UPDATE opencode_fleet_pairings SET access_expires_at = ${expiry}, server_grants = ${grants}
    WHERE ${pending(fleet, digest, now)} RETURNING id
  `).pipe(Effect.map((rows) => rows.length === 1));
}

export function activeOpenCodePairing(fleet: string, id: string, now: number) {
  return execute<PairingRow>(sql`
    SELECT id, device_id, user_id, server_grants FROM opencode_fleet_pairings
    WHERE id = ${id} AND fleet_id = ${fleet} AND access_expires_at > ${now}
  `).pipe(Effect.map(([row]) => row));
}

export function revokeOpenCodePairing(fleet: string, id: string, user: string) {
  return execute(sql`
    DELETE FROM opencode_fleet_pairings WHERE id = ${id} AND fleet_id = ${fleet} AND user_id = ${user}
    RETURNING id
  `).pipe(Effect.map((rows) => rows.length === 1));
}

export function crewPreference(fleet: string, user: string) {
  return execute<{ preferred_officer: string | null; preferred_crew: string | null }>(sql`
    SELECT preferred_officer, preferred_crew FROM fleet_access_grants
    WHERE fleet_id = ${fleet} AND user_id = ${user}
  `).pipe(
    Effect.map(([row]) =>
      row?.preferred_officer && row.preferred_crew
        ? { officerId: row.preferred_officer, crewId: row.preferred_crew }
        : null,
    ),
  );
}

export function saveCrewPreference(
  fleet: string,
  user: string,
  preference: { officerId: string; crewId: string } | null,
) {
  return execute(sql`
    UPDATE fleet_access_grants SET preferred_officer = ${preference?.officerId ?? null},
      preferred_crew = ${preference?.crewId ?? null}
    WHERE fleet_id = ${fleet} AND user_id = ${user}
    RETURNING user_id
  `);
}
