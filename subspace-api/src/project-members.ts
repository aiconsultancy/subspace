import { Schema } from "effect";
import { InitiativeMember } from "./initiative-contract";
import { NullableString, Uuid } from "./validation";
import { onBackend } from "./db/selected";
import type { Member } from "./identity";
import type { MembershipRole } from "./stores/initiative-members/contract";
import { changeProjectMemberWith, listProjectMembersWith } from "./stores/project-members/policy";
import { projectRosterStorePostgres } from "./stores/project-members/postgres";
import { projectRosterStoreSqlite } from "./stores/project-members/sqlite";

export const ProjectMemberPage = Schema.Struct({
  version: Schema.Int,
  items: Schema.Array(InitiativeMember),
  nextCursor: NullableString,
});

export const ProjectMemberChange = Schema.Struct({
  projectId: Uuid,
  version: Schema.Int,
  member: Schema.NullOr(InitiativeMember),
});

type Page = { limit?: number; cursor?: string };

export function listProjectMembers(member: Member, projectId: string, query: Page) {
  return onBackend({
    postgres: (db) =>
      listProjectMembersWith(projectRosterStorePostgres(db), member, projectId, query),
    sqlite: (activity) =>
      listProjectMembersWith(projectRosterStoreSqlite(activity), member, projectId, query),
  });
}

export function changeProjectMember(
  member: Member,
  projectId: string,
  userId: string,
  version: number,
  role: MembershipRole | null,
) {
  return onBackend({
    postgres: (db) =>
      changeProjectMemberWith(
        projectRosterStorePostgres(db),
        member,
        projectId,
        userId,
        version,
        role,
      ),
    sqlite: (activity) =>
      changeProjectMemberWith(
        projectRosterStoreSqlite(activity),
        member,
        projectId,
        userId,
        version,
        role,
      ),
  });
}
