import { Effect } from "effect";
import { cursorAfter, cursorAnchor } from "../../paging";
import { problem } from "../../problems";
import { isUuid } from "../../validation";
import type { Member } from "../../identity";
import type { AuditFields } from "../audit/contract";
import type { MembershipRole } from "../initiative-members/contract";
import { requireActiveBranch, requireInitiativeAdministrator } from "../initiative-members/policy";
import type { ProjectRosterEdits, ProjectRosterStore } from "./contract";

// PostgreSQL stores the shared project version as a signed 32-bit integer.
export const maxProjectVersion = 2_147_483_647;

export function projectOf(edits: ProjectRosterEdits, organisationId: string, id: string) {
  return Effect.gen(function* () {
    const row = yield* edits.project(organisationId, id);
    if (!row) return yield* Effect.fail(problem(404, "Project not found."));
    return row;
  });
}

function membershipAudit(
  projectId: string,
  userId: string,
  from: MembershipRole | null,
  to: MembershipRole | null,
  version: number,
): AuditFields {
  return {
    action:
      from === null
        ? "project.memberAdded"
        : to === null
          ? "project.memberRemoved"
          : "project.memberRoleChanged",
    entityType: "project",
    entityId: projectId,
    projectId,
    summary: "Project membership changed.",
    changes: { userId, from, to, version },
  };
}

/** One page of a project's roster, in userId order, bound to the project and its version. */
export function listProjectMembersWith(
  store: ProjectRosterStore,
  member: Member,
  projectId: string,
  query: { limit?: number; cursor?: string },
) {
  return store.transaction(
    (edits) =>
      Effect.gen(function* () {
        yield* requireInitiativeAdministrator(edits, member);
        const { id, version } = yield* projectOf(edits, member.organisationId, projectId);
        const filter = { organisationId: member.organisationId, projectId: id, version };
        const after = yield* cursorAnchor(filter, query.cursor);
        if (after !== undefined && !isUuid(after))
          return yield* Effect.fail(problem(400, "The cursor has an invalid membership key."));
        const limit = query.limit ?? 50;
        if (limit > 100) return yield* Effect.fail(problem(400, "Use a page size from 1 to 100."));
        const rows = yield* edits.roster(member.organisationId, id, after, limit + 1);
        const items = rows.slice(0, limit);
        const last = items.at(-1);
        return {
          version,
          items,
          nextCursor: last && rows.length > limit ? cursorAfter(filter, last.userId) : null,
        };
      }),
    member.organisationId,
    "read",
  );
}

/**
 * Sets or removes one person's direct role on a project. Only a change that alters the
 * stored membership advances the version and records an audit row. An unchanged role returns the
 * current version.
 */
export function changeProjectMemberWith(
  store: ProjectRosterStore,
  member: Member,
  projectId: string,
  userId: string,
  version: number,
  role: MembershipRole | null,
) {
  return Effect.gen(function* () {
    const targetUserId = userId.toLowerCase();
    const organisationId = member.organisationId;
    return yield* store.transaction(
      (edits) =>
        Effect.gen(function* () {
          yield* requireInitiativeAdministrator(edits, member);
          const row = yield* projectOf(edits, organisationId, projectId);
          if (row.version !== version)
            return yield* Effect.fail(problem(409, "The project version is stale.", row.version));
          if (role !== null) {
            if (row.archivedAt || !row.initiativeId)
              return yield* Effect.fail(
                problem(409, "Choose an active project placed on an initiative."),
              );
            const initiative = yield* edits.initiative(organisationId, row.initiativeId);
            if (!initiative)
              return yield* Effect.fail(problem(409, "The project initiative is unavailable."));
            yield* requireActiveBranch(edits, organisationId, initiative);
          }
          const from = (yield* edits.membership(organisationId, row.id, targetUserId)) ?? null;
          const person =
            role === null ? undefined : yield* edits.activeUser(organisationId, targetUserId);
          if (role !== null && !person)
            return yield* Effect.fail(
              problem(400, "Project membership requires an active human organisation member."),
            );
          const result = {
            projectId: row.id,
            version,
            member: role === null || !person ? null : { ...person, role },
          };
          if (from === role) return result;
          if (version === maxProjectVersion)
            return yield* Effect.fail(
              problem(409, "The project version limit is reached.", version),
            );
          if (role === null) yield* edits.deleteMembership(organisationId, row.id, targetUserId);
          else yield* edits.upsertMembership(organisationId, row.id, targetUserId, role);
          const nextVersion = version + 1;
          yield* edits.setVersion(organisationId, row.id, nextVersion);
          yield* edits.audit(
            member,
            membershipAudit(row.id, targetUserId, from, role, nextVersion),
          );
          return { ...result, version: nextVersion };
        }),
      organisationId,
      "write",
    );
  });
}
