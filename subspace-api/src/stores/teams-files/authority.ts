import { sql, type SQL } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { signedInAs, type RoleSource } from "../../identity";
import { problem } from "../../problems";
import type { FleetOwnershipReads } from "../fleet-ownership/contract";
import { lockProjectFleetsWith } from "../fleet-ownership/policy";
import { fleetOwnershipPostgres } from "../fleet-ownership/postgres";
import { fleetOwnershipSqlite } from "../fleet-ownership/sqlite";
import { postgresRows, sqliteRows } from "../fleet-reads/queries";
import { visibleProject } from "../initiative-access/policy";
import { requireActiveBranch } from "../initiative-members/policy";
import type { SqliteIssueTransaction } from "../issue-activity/sqlite";
import type { SignInAccount } from "../member-lookup/lookup";
import { findSignedInMemberPostgres } from "../member-lookup/postgres";
import { findSignedInMemberSqlite } from "../member-lookup/sqlite";
import type { ProjectRosterEdits } from "../project-members/contract";
import { projectRosterEditsPostgres } from "../project-members/postgres";
import { projectRosterEditsSqlite } from "../project-members/sqlite";

type Target = {
  organisationId: string;
  projectId: string;
  fleetId: string;
  officerId: string;
  source: RoleSource;
};

const deny = () => Effect.fail(problem(403, "Teams project files are unavailable."));
function current(
  config: Target,
  lookup: ReturnType<typeof findSignedInMemberPostgres>,
  roster: ProjectRosterEdits,
  ownership: FleetOwnershipReads,
  read: ReturnType<typeof postgresRows>,
  scope: SQL,
) {
  return Effect.gen(function* () {
    const { organisationId, officerId, fleetId, projectId, source } = config;
    const actor = (yield* lookup)?.member;
    if (!actor?.active || actor.agentRank || actor.organisationId !== organisationId)
      return yield* deny();
    const member = signedInAs(actor, source);
    const project = yield* roster.project(organisationId, projectId);
    if (
      !project?.initiativeId ||
      project.archivedAt ||
      !visibleProject(yield* roster.scopedPolicy(member), project)
    )
      return yield* deny();
    const fleets = yield* lockProjectFleetsWith(ownership, organisationId, projectId);
    if (!fleets.includes(fleetId)) return yield* deny();
    const branch = yield* roster.initiative(organisationId, project.initiativeId);
    if (!branch) return yield* deny();
    yield* requireActiveBranch(roster, organisationId, branch);
    const [officer] = yield* read(sql`
      select u.id from users u
      where u.organisation_id=${organisationId} and u.id=${officerId} and u.active
        and u.agent_rank='rearAdmiral' and u.agent_fleet_id=${fleetId} and u.agent_ship_id is null
        and not exists (select 1 from users other where other.organisation_id=u.organisation_id
          and other.agent_fleet_id=u.agent_fleet_id and other.active
          and other.agent_rank='rearAdmiral' and other.id<>u.id)
        and exists (select 1 from agent_credentials k where k.organisation_id=u.organisation_id
          and k.user_id=u.id and k.revoked_at is null and ${scope})`);
    if (!officer) return yield* deny();
    return { member, projectId, project: project.name };
  });
}

export const authorityPostgres =
  (tx: EffectPgDatabase) => (target: Target, account: SignInAccount) =>
    current(
      target,
      findSignedInMemberPostgres(tx, account),
      projectRosterEditsPostgres(tx, false),
      fleetOwnershipPostgres(tx),
      postgresRows(tx),
      sql`'api'=any(k.scopes)`,
    );
export const authoritySqlite =
  (tx: SqliteIssueTransaction) => (target: Target, account: SignInAccount) =>
    current(
      target,
      findSignedInMemberSqlite(tx, account),
      projectRosterEditsSqlite(tx, Effect.void),
      fleetOwnershipSqlite(tx),
      sqliteRows(tx),
      sql`exists(select 1 from json_each(k.scopes) where value='api')`,
    );
