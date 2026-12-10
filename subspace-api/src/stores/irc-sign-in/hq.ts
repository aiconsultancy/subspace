import { sql } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { IrcOrganisation } from "./contract";

type HqTables = Pick<
  typeof postgres | typeof sqlite,
  | "organisations"
  | "users"
  | "fleets"
  | "initiatives"
  | "initiativeMemberships"
  | "initiativeStakeholders"
>;

export type HqRow = { organisationId: string; multipleFleets: number; username: string | null };

/** The shared room admits active officers and the people assigned to live initiative branches. */
export function hqRoster(tables: HqTables, org: IrcOrganisation) {
  const {
    organisations,
    users,
    fleets,
    initiatives,
    initiativeMemberships,
    initiativeStakeholders,
  } = tables;
  return sql`
    with recursive organisation as (
      select id from ${organisations}
      where provider = ${org.provider} and external_id = ${org.externalOrganisation}
    ),
    live_initiatives(id, owner_id, organisation_id) as (
      select id, owner_id, organisation_id from ${initiatives}
      where organisation_id in (select id from organisation)
        and parent_id is null and not archived
      union all
      select child.id, child.owner_id, child.organisation_id
      from ${initiatives} child
      join live_initiatives parent on parent.organisation_id = child.organisation_id
        and parent.id = child.parent_id
      where not child.archived
    ),
    initiative_people(user_id) as (
      select owner_id from live_initiatives
      union
      select member.user_id from ${initiativeMemberships} member
      join live_initiatives live on live.organisation_id = member.organisation_id
        and live.id = member.initiative_id
      union
      select stakeholder.user_id from ${initiativeStakeholders} stakeholder
      join live_initiatives live on live.organisation_id = stakeholder.organisation_id
        and live.id = stakeholder.initiative_id
    )
    select organisation.id as "organisationId", case when (
      select count(*) from ${fleets} where organisation_id = organisation.id
    ) >= 2 then 1 else 0 end as "multipleFleets", person.username
    from organisation
    left join ${users} person on person.organisation_id = organisation.id
      and person.active and person.username is not null
      and (
        (person.agent_rank = 'rearAdmiral' and exists (
          select 1 from ${fleets} fleet where fleet.organisation_id = organisation.id
            and (fleet.id = person.agent_fleet_id
              or (person.agent_fleet_id is null and fleet.slug = person.agent_fleet))
        ))
        or (person.agent_rank is null and (
          person.role = 'admin' or person.id in (select user_id from initiative_people)
        ))
      )
    order by person.username
  `;
}

export function hqRosterReply(rows: readonly HqRow[]) {
  return {
    organisationId: rows[0]?.organisationId,
    multipleFleets: rows[0]?.multipleFleets === 1,
    accounts: rows.flatMap(({ username }) => (username ? [username] : [])),
  };
}
