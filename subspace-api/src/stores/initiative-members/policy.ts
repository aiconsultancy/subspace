import { Effect } from "effect";
import { isAdministrator, requestRole, type Member } from "../../identity";
import { cursorAfter, cursorAnchor } from "../../paging";
import { problem } from "../../problems";
import { isUuid } from "../../validation";
import type { AuditFields } from "../audit/contract";
import type { InitiativeRow, MembershipRole, RosterEdits, RosterStore } from "./contract";

const adminRequired = () => problem(403, "Initiative membership requires a human administrator.");

/** A human administrator, rechecked on the stored account under the caller's transaction. */
export function requireInitiativeAdministrator(edits: Pick<RosterEdits, "actor">, member: Member) {
  return Effect.gen(function* () {
    if (!isAdministrator(member)) return yield* Effect.fail(adminRequired());
    const current = yield* edits.actor(member.organisationId, member.id);
    if (
      !current?.active ||
      current.agentRank ||
      requestRole(current, {
        roleSource: member.roleSource ?? "provisioned",
        tokenGrant: member.tokenGrant ?? null,
      }) !== "admin"
    )
      return yield* Effect.fail(adminRequired());
  });
}

/** The audit row for one membership change, as every backend records it. */
export function membershipAudit(
  initiativeId: string,
  userId: string,
  from: MembershipRole | null,
  to: MembershipRole | null,
  version: number,
): AuditFields {
  const action =
    from === null
      ? "initiative.memberAdded"
      : to === null
        ? "initiative.memberRemoved"
        : "initiative.memberRoleChanged";
  return {
    action,
    entityType: "initiative",
    entityId: initiativeId,
    summary: "Initiative membership changed.",
    changes: { userId, from, to, version },
  };
}

function initiativeOf(edits: Pick<RosterEdits, "initiative">, organisationId: string, id: string) {
  return Effect.gen(function* () {
    const row = yield* edits.initiative(organisationId, id);
    if (!row) return yield* Effect.fail(problem(404, "Initiative not found."));
    return row;
  });
}

/** An initiative and its ancestors must all be unarchived before the roster may change. */
export function requireActiveBranch(
  edits: Pick<RosterEdits, "initiative">,
  organisationId: string,
  initiative: InitiativeRow,
) {
  return Effect.gen(function* () {
    let row = initiative;
    for (let depth = 1; depth <= 5; depth += 1) {
      if (row.archived)
        return yield* Effect.fail(problem(409, "Unarchive the initiative branch before editing."));
      if (row.parentId === null) return;
      row = yield* initiativeOf(edits, organisationId, row.parentId);
    }
    return yield* Effect.fail(problem(409, "The initiative ancestry is invalid."));
  });
}

/** One page of an initiative's roster, in userId order, bound to the initiative and its version. */
export function listInitiativeMembersWith(
  store: RosterStore,
  member: Member,
  initiativeId: string,
  query: { limit?: number; cursor?: string },
) {
  return store.transaction(
    (edits) =>
      Effect.gen(function* () {
        yield* requireInitiativeAdministrator(edits, member);
        const { id, ownerId, version } = yield* initiativeOf(
          edits,
          member.organisationId,
          initiativeId,
        );
        const filter = { organisationId: member.organisationId, initiativeId: id, version };
        const after = yield* cursorAnchor(filter, query.cursor);
        if (after !== undefined && !isUuid(after))
          return yield* Effect.fail(problem(400, "The cursor has an invalid membership key."));
        const limit = query.limit ?? 50;
        const rows = yield* edits.roster(member.organisationId, id, after, limit + 1);
        const items = rows.slice(0, limit);
        const last = items.at(-1);
        return {
          ownerId,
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
 * Sets or removes one person's direct role on an initiative. Only a change that alters the
 * stored membership advances the version and records an audit row. An unchanged role returns the
 * current version.
 */
export function changeInitiativeMemberWith(
  store: RosterStore,
  member: Member,
  initiativeId: string,
  userId: string,
  version: number,
  role: MembershipRole | null,
) {
  return Effect.gen(function* () {
    if (!isAdministrator(member)) return yield* Effect.fail(adminRequired());
    const targetUserId = userId.toLowerCase();
    const organisationId = member.organisationId;
    return yield* store.transaction(
      (edits) =>
        Effect.gen(function* () {
          yield* requireInitiativeAdministrator(edits, member);
          const row = yield* initiativeOf(edits, organisationId, initiativeId);
          if (row.version !== version)
            return yield* Effect.fail(
              problem(409, "The initiative version is stale.", row.version),
            );
          yield* requireActiveBranch(edits, organisationId, row);
          const from = (yield* edits.membership(organisationId, row.id, targetUserId)) ?? null;
          const person =
            role === null ? undefined : yield* edits.activeUser(organisationId, targetUserId);
          if (role !== null && !person)
            return yield* Effect.fail(
              problem(400, "Membership requires an active organisation member."),
            );
          const result = {
            initiativeId: row.id,
            version,
            member: role === null || !person ? null : { ...person, role },
          };
          if (from === role) return result;
          if (version === 2147483647)
            return yield* Effect.fail(
              problem(409, "The initiative version limit is reached.", version),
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
