import { sql, type SQL } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { signedInAs, type RoleSource } from "../../identity";
import { problem } from "../../problems";
import { isUuid } from "../../validation";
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

export type ReviewTarget = {
  organisationId: string;
  projectId: string;
  officerId: string;
  fleetId: string;
  tenantId: string;
};

const deny = () => Effect.fail(problem(403, "Teams review unavailable."));

/** The caller holds the organisation write lock or SQLite's immediate transaction. */
function authority(
  read: ReturnType<typeof postgresRows>,
  apiScope: SQL,
  ownership: FleetOwnershipReads,
  roster: ProjectRosterEdits,
  resolve: (account: SignInAccount) => ReturnType<typeof findSignedInMemberPostgres>,
) {
  const projectFor = (target: ReviewTarget) =>
    Effect.gen(function* () {
      const { organisationId, projectId, officerId, fleetId, tenantId } = target;
      if (!isUuid(tenantId)) return yield* deny();
      const [officer] = yield* read(sql`
      select u.id from users u
      where u.organisation_id = ${organisationId} and u.id = ${officerId}
        and u.active and u.agent_rank = 'rearAdmiral'
        and u.agent_fleet_id = ${fleetId} and u.agent_ship_id is null
        and not exists (
          select 1 from users other where other.organisation_id = u.organisation_id
            and other.agent_fleet_id = u.agent_fleet_id and other.active
            and other.agent_rank = 'rearAdmiral' and other.id <> u.id)
        and exists (
          select 1 from agent_credentials k where k.organisation_id = u.organisation_id
            and k.user_id = u.id and k.revoked_at is null and ${apiScope})`);
      if (!officer) return yield* deny();
      const project = yield* roster.project(organisationId, projectId);
      if (!project?.initiativeId || project.archivedAt) return yield* deny();
      const fleets = yield* lockProjectFleetsWith(ownership, organisationId, projectId);
      if (!fleets.includes(fleetId)) return yield* deny();
      // Fleet inheritance stops at the nearest assignment. Archive checks continue to the root.
      const initiative = yield* roster.initiative(organisationId, project.initiativeId);
      if (!initiative) return yield* deny();
      yield* requireActiveBranch(roster, organisationId, initiative);
      return project;
    });

  const reviewer = (target: ReviewTarget, objectId: string, source: RoleSource) =>
    Effect.gen(function* () {
      const project = yield* projectFor(target);
      if (!isUuid(objectId)) return yield* deny();
      const found = yield* resolve({
        provider: "entra",
        externalOrganisation: target.tenantId.toLowerCase(),
        subject: objectId.toLowerCase(),
      });
      const user = found?.member;
      if (!user?.active || user.agentRank || user.organisationId !== target.organisationId)
        return yield* deny();
      const actor = signedInAs(user, source);
      if (!visibleProject(yield* roster.scopedPolicy(actor), project)) return yield* deny();
      return actor;
    });
  return { check: (target: ReviewTarget) => Effect.asVoid(projectFor(target)), reviewer };
}

export const authorityPostgres = (tx: EffectPgDatabase) =>
  authority(
    postgresRows(tx),
    sql`'api' = any(k.scopes)`,
    fleetOwnershipPostgres(tx),
    projectRosterEditsPostgres(tx, true),
    (account) => findSignedInMemberPostgres(tx, account),
  );

export const authoritySqlite = (tx: SqliteIssueTransaction) =>
  authority(
    sqliteRows(tx),
    sql`exists (select 1 from json_each(k.scopes) where value = 'api')`,
    fleetOwnershipSqlite(tx),
    projectRosterEditsSqlite(tx, Effect.void),
    (account) => findSignedInMemberSqlite(tx, account),
  );
