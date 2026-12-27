import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { SelectedDatabase } from "../db/selected";
import { officerMessagingRoles } from "../fleet-access-schema";
import type { Member } from "../identity";
import { problem } from "../problems";
import { postgresRows, sqliteRows } from "./fleet-reads/queries";
import { settableUsername } from "./usernames/rules";

type Account = {
  account: string;
  subjectId: string;
} & (
  | { authority: "human"; role: "admiral" | "fleetAdmin" }
  | { authority: "agent"; role: "rearAdmiral" | "captain" }
);

type GrantRow = Account & { host: string; port: number; tls: boolean | number };

const denied = () =>
  Effect.fail(problem(403, "Managed IRC requires a signed officer assigned to this fleet."));

/** Authentication precedes this query. Recheck the signing key, current assignment,
 * IRC server and every grant in one snapshot, including after a rename or revocation. */
export function ircGrants(member: Member, fleet: string, nonce: string) {
  return Effect.gen(function* () {
    const fleetId = fleet.toLowerCase();
    const { organisationId, id, agentRank, agentShipId, keyCredential } = member;
    if (
      !keyCredential?.scopes.includes("api") ||
      member.service ||
      member.agentFleetId !== fleetId ||
      !(agentRank === "captain" || agentRank === "rearAdmiral")
    )
      return yield* denied();

    const database = yield* SelectedDatabase;
    const postgres = database.backend === "postgres";
    const read = postgres ? postgresRows(database.db) : sqliteRows(database.db);
    const apiScope = postgres
      ? sql`'api' = any(k.scopes)`
      : sql`exists (select 1 from json_each(k.scopes) where value = 'api')`;
    const rows = yield* read<GrantRow>(sql`
      with placements as (
        select u.id, u.username, u.agent_rank, u.agent_ship_id,
          count(*) over (partition by u.agent_ship_id) as occupants
        from users u
        where u.organisation_id = ${organisationId} and u.agent_fleet_id = ${fleetId}
          and u.active and ((u.agent_rank = 'rearAdmiral' and u.agent_ship_id is null)
            or (u.agent_rank = 'captain' and u.agent_ship_id is not null))
      ), officers as (
        select p.* from placements p
        where p.occupants = 1 and p.username is not null and exists (
          select 1 from agent_credentials k
          where k.organisation_id = ${organisationId} and k.user_id = p.id
            and k.revoked_at is null and ${apiScope}
            and (p.id <> ${id} or k.id = ${keyCredential.id})
        )
      ), accounts as (
        select username, id, 'agent' as authority, agent_rank as role from officers
        union all
        select u.username, u.id, 'human', g.role from fleet_access_grants g
          join users u on u.organisation_id = g.organisation_id and u.id = g.user_id
        where g.organisation_id = ${organisationId} and g.fleet_id = ${fleetId}
          and g.role in ${officerMessagingRoles} and u.active
          and u.agent_rank is null and u.username is not null
      )
      select f.irc_host as host, f.irc_port as port, f.irc_tls as tls,
        a.username as account, a.id as "subjectId", a.authority, a.role
      from fleets f cross join accounts a
      where f.organisation_id = ${organisationId} and f.id = ${fleetId}
        and f.irc_host is not null and f.irc_port is not null and f.irc_tls is not null
        and exists (
          select 1 from officers where id = ${id} and agent_rank = ${agentRank}
            and ${agentShipId ? sql`agent_ship_id = ${agentShipId}` : sql`agent_ship_id is null`}
        )
      order by a.id`);
    const first = rows[0];
    if (!first) return yield* denied();
    const accounts = rows
      .filter(({ account }) => settableUsername.test(account))
      .map(({ host: _host, port: _port, tls: _tls, ...account }) => account);
    if (!accounts.some((a) => a.subjectId === id)) return yield* denied();
    return {
      fleetId,
      officerId: id,
      shipId: agentShipId,
      nonce,
      server: { host: first.host, port: first.port, tls: Boolean(first.tls) },
      accounts,
    };
  });
}
