import { Effect } from "effect";
import { type Member, usesTokenRoles } from "../../identity";
import { cursorAfter, cursorAnchor } from "../../paging";
import { dateTimeOrNull } from "../../validation";
import type { RosterStore } from "./contract";
import { requireInitiativeAdministrator } from "./policy";

export type PeopleQueryInput = {
  readonly cursor?: string;
  readonly limit?: number;
  readonly q?: string;
  readonly membership?: "none";
  readonly kind?: "human" | "agent";
};

/**
 * One page of the organisation's active humans, with their administrator status, memberships
 * and owned initiatives. `membership: "none"` keeps only people without access. Paging follows
 * the sort key, and the cursor is bound to the filters it was issued for.
 */
export function listPeopleWith(store: RosterStore, member: Member, query: PeopleQueryInput) {
  return store.transaction(
    (edits) =>
      Effect.gen(function* () {
        yield* requireInitiativeAdministrator(edits, member);
        const organisationId = member.organisationId;
        const filter = {
          organisationId,
          view: "initiativeAccess",
          membership: query.membership,
          kind: query.kind,
          q: query.q,
        };
        const after = yield* cursorAnchor(filter, query.cursor);
        if (query.kind === "agent") return { items: [], nextCursor: null };
        const limit = query.limit ?? 50;
        const useTokenRole = usesTokenRoles(member);
        const people = yield* edits.people(
          organisationId,
          { q: query.q, withoutAccess: query.membership === "none", useTokenRole },
          after,
          limit + 1,
        );
        const items = people.slice(0, limit);
        const last = items.at(-1);
        if (!last) return { items: [], nextCursor: null };
        const nextCursor = people.length > limit ? cursorAfter(filter, last.key) : null;
        const ids = items.map(({ id }) => id);
        const memberships = Map.groupBy(
          yield* edits.personMemberships(organisationId, ids),
          ({ userId }) => userId,
        );
        const projectMemberships = Map.groupBy(
          yield* edits.personProjectMemberships(organisationId, ids),
          ({ userId }) => userId,
        );
        const ownerships = Map.groupBy(
          yield* edits.personOwnerships(organisationId, ids),
          ({ userId }) => userId,
        );
        return {
          items: items.map(
            ({
              id,
              displayName,
              username,
              email,
              isAdmin,
              isAdminForAllSignIns,
              lastActiveAt,
            }) => ({
              id,
              displayName,
              username,
              email,
              kind: "human" as const,
              isAdmin,
              isAdminForAllSignIns,
              initiativeMemberships: (memberships.get(id) ?? []).map(({ initiativeId, role }) => ({
                initiativeId,
                role,
              })),
              projectMemberships: (projectMemberships.get(id) ?? []).map(({ projectId, role }) => ({
                projectId,
                role,
              })),
              ownedInitiativeIds: (ownerships.get(id) ?? []).map(
                ({ id: initiativeId }) => initiativeId,
              ),
              lastActiveAt: dateTimeOrNull(lastActiveAt),
            }),
          ),
          nextCursor,
        };
      }),
    member.organisationId,
    "read",
  );
}
