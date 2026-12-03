import { Effect } from "effect";
import { type Member } from "../../identity";
import { byKey, page } from "../../paging";
import { dateTimeOrNull } from "../../validation";
import type { PersonRow, RosterStore } from "./contract";
import { requireInitiativeAdministrator } from "./policy";

export type PeopleQueryInput = {
  readonly cursor?: string;
  readonly limit?: number;
  readonly membership?: "none";
};

/**
 * One page of the organisation's active humans, each with their direct memberships and owned
 * initiatives. `membership: "none"` keeps only people with neither. Paging follows the sort key,
 * and the cursor is bound to the filters it was issued for.
 */
export function listPeopleWith(store: RosterStore, member: Member, query: PeopleQueryInput) {
  return store.transaction(
    (edits) =>
      Effect.gen(function* () {
        yield* requireInitiativeAdministrator(edits, member);
        const organisationId = member.organisationId;
        const people = yield* edits.people(organisationId, query.membership === "none");
        const key = ({ key }: PersonRow) => key;
        const result = yield* page(
          [...people].sort(byKey(key)),
          { organisationId, view: "initiativeAccess", membership: query.membership },
          key,
          query.limit ?? 50,
          query.cursor,
        );
        if (result.items.length === 0) return { items: [], nextCursor: result.nextCursor };
        const ids = result.items.map(({ id }) => id);
        const memberships = Map.groupBy(
          yield* edits.personMemberships(organisationId, ids),
          ({ userId }) => userId,
        );
        const ownerships = Map.groupBy(
          yield* edits.personOwnerships(organisationId, ids),
          ({ userId }) => userId,
        );
        return {
          items: result.items.map(({ id, displayName, username, email, lastActiveAt }) => ({
            id,
            displayName,
            username,
            email,
            kind: "human" as const,
            initiativeMemberships: (memberships.get(id) ?? []).map(({ initiativeId, role }) => ({
              initiativeId,
              role,
            })),
            ownedInitiativeIds: (ownerships.get(id) ?? []).map(
              ({ id: initiativeId }) => initiativeId,
            ),
            lastActiveAt: dateTimeOrNull(lastActiveAt),
          })),
          nextCursor: result.nextCursor,
        };
      }),
    member.organisationId,
    "read",
  );
}
