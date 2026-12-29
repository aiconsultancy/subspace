import { withCrew } from "../../crew";
import { Effect } from "effect";
import { directFleetIds } from "../../initiative-access";
import type { Member } from "../../identity";
import type { ChannelChanges, CreateInitiative, InitiativeEdit } from "../../initiative-contract";
import { problem } from "../../problems";
import { requireReparentOwnershipWith } from "../fleet-ownership/policy";
import { membershipAudit } from "../initiative-members/policy";
import { ancestors, type InitiativeRows, inArchivedBranch } from "../initiative-reads/reads";
import type { InitiativeChanges, InitiativeEdits, InitiativeWriteStore } from "./contract";

function allowedParent(rows: InitiativeRows, parentId: string | null, id?: string) {
  if (!parentId) return true;
  const parent = rows.get(parentId)?.initiative;
  if (!parent || parent.archived || !["planned", "active"].includes(parent.status)) return false;
  const parents = ancestors(parent, rows);
  if (parentId === id || parents.some((row) => row.id === id || row.archived)) return false;
  if (!id) return parents.length + 2 <= 5;
  const subtreeDepth = [...rows.values()].reduce((depth, { initiative }) => {
    const path = ancestors(initiative, rows);
    const at = path.findIndex((row) => row.id === id);
    return at === -1 ? depth : Math.max(depth, path.length - at);
  }, 0);
  return parents.length + 2 + subtreeDepth <= 5;
}

/**
 * Whether every ID names an active member of the organisation. `humanOnly` refuses agents. No IDs
 * need no lookup.
 */
function activeMembers(
  edits: InitiativeEdits,
  organisationId: string,
  ids: readonly string[],
  humanOnly = false,
) {
  return Effect.gen(function* () {
    if (!ids.length) return true;
    return (yield* edits.activeUsers(organisationId, ids, humanOnly)).length === ids.length;
  });
}

/**
 * Creates an initiative for a human administrator. The refusal comes before the write lock, and
 * the stored administrator is rechecked under it. Each member added records a membership audit row.
 */
export function createInitiativeWith(
  store: InitiativeWriteStore,
  member: Member,
  payload: typeof CreateInitiative.Type,
) {
  return Effect.gen(function* () {
    if (member.role !== "admin" || member.agentRank)
      return yield* Effect.fail(
        problem(403, "Initiative creation requires a human Subspace administrator."),
      );
    const organisationId = member.organisationId;
    return yield* store.transaction(
      (edits) =>
        Effect.gen(function* () {
          yield* edits.requireAdmin(member);
          const { channelConfiguration, relayedCrew: _relay, ...fields } = payload;
          const ownerId = fields.ownerId.toLowerCase();
          const rows = yield* edits.rows(organisationId);
          if (!allowedParent(rows, fields.parentId ?? null))
            return yield* Effect.fail(
              problem(400, "Select an available parent within the five-level hierarchy."),
            );
          const ids = [
            ...new Set(channelConfiguration?.memberUserIds?.map((id) => id.toLowerCase())),
          ];
          const scoped = (yield* edits.policy(member, rows)).mode === "scoped";
          if (
            !(yield* activeMembers(edits, organisationId, [ownerId], scoped)) ||
            !(yield* activeMembers(edits, organisationId, ids))
          )
            return yield* Effect.fail(
              problem(400, "Owners and new memberships require active organisation members."),
            );
          const row = yield* edits.insertInitiative({
            ...fields,
            ownerId,
            organisationId,
            channels: channelConfiguration?.channels ?? "",
          });
          if (!row) return yield* Effect.fail(problem(500, "Initiative could not be created."));
          if (ids.length) yield* edits.insertMemberships(organisationId, row.id, ids);
          for (const userId of ids)
            yield* edits.audit(
              member,
              membershipAudit(row.id, userId, null, "contributor", row.version),
            );
          return yield* edits.read(member, row.id);
        }),
      organisationId,
    );
  });
}

/**
 * Changes an initiative's fields for its owner or an administrator, under the version it was read
 * at. A scoped caller must hold a grant and be a human administrator. A reparent passes the fleet
 * ownership check, and an owner change records an audit row and must name an active owner.
 */
export function updateInitiativeWith(
  store: InitiativeWriteStore,
  member: Member,
  id: string,
  payload: InitiativeEdit,
) {
  const organisationId = member.organisationId;
  return store.transaction(
    (edits) =>
      Effect.gen(function* () {
        const rows = yield* edits.rows(organisationId);
        const row = rows.get(id)?.initiative;
        if (!row) return yield* Effect.fail(problem(404, "Initiative not found."));
        const policy = yield* edits.policy(member, rows);
        if (policy.mode === "scoped") {
          if (!policy.grants.has(id))
            return yield* Effect.fail(problem(404, "Initiative not found."));
          yield* edits.requireAdmin(member);
        }
        if (member.role !== "admin" && row.ownerId !== member.id) {
          return yield* Effect.fail(
            problem(
              403,
              "Initiative changes require the initiative owner or an organisation admin.",
            ),
          );
        }
        const { version, relayedCrew, ...fields } = payload;
        const actor = yield* withCrew(member, relayedCrew);
        const changes: InitiativeChanges =
          "ownerId" in fields && fields.ownerId
            ? { ...fields, ownerId: fields.ownerId.toLowerCase() }
            : fields;
        if (row.version !== version)
          return yield* Effect.fail(problem(409, "The initiative version is stale.", row.version));
        if (!Object.keys(changes).length)
          return yield* Effect.fail(problem(400, "Supply an initiative field to update."));
        if (
          ancestors(row, rows).some((parent) => parent.archived) ||
          (row.archived && !("archived" in changes))
        ) {
          return yield* Effect.fail(
            problem(409, "Unarchive the initiative branch before editing."),
          );
        }
        if ("parentId" in changes && changes.parentId !== row.parentId) {
          const parentId = changes.parentId ?? null;
          if (!allowedParent(rows, parentId, id)) {
            return yield* Effect.fail(
              problem(400, "Select an available parent within the five-level hierarchy."),
            );
          }
          yield* requireReparentOwnershipWith(edits.ownership, member, id, parentId);
        }
        if (
          "ownerId" in changes &&
          changes.ownerId &&
          !(yield* activeMembers(
            edits,
            organisationId,
            [changes.ownerId],
            policy.mode === "scoped",
          ))
        ) {
          return yield* Effect.fail(
            problem(400, "The owner must be an active organisation member."),
          );
        }
        yield* edits.updateInitiative(organisationId, id, changes);
        if ("ownerId" in changes && changes.ownerId && changes.ownerId !== row.ownerId)
          yield* edits.audit(actor, {
            action: "initiative.ownerChanged",
            entityType: "initiative",
            entityId: id,
            summary: "Initiative owner changed.",
            changes: { from: row.ownerId, to: changes.ownerId, version: row.version + 1 },
          });
        else if (relayedCrew)
          yield* edits.audit(actor, {
            action: "initiative.updated",
            entityType: "initiative",
            entityId: id,
            summary: "Changed an initiative.",
            changes: {
              fields: Object.keys(changes),
              ...("archived" in changes && { archived: changes.archived }),
              version: row.version + 1,
            },
          });
        return yield* edits.read(member, id);
      }),
    organisationId,
  );
}

/** Updates the primary assignment for older clients, or the whole set at the given version. */
export function assignFleetWith(
  store: InitiativeWriteStore,
  member: Member,
  id: string,
  assignment: string | null | { fleetIds: readonly string[]; version: number },
) {
  return Effect.gen(function* () {
    if (member.role !== "admin" || member.agentRank)
      return yield* Effect.fail(
        problem(403, "Fleet assignment requires organisation admin access."),
      );
    const organisationId = member.organisationId.toLowerCase();
    return yield* store.transaction(
      (edits) =>
        Effect.gen(function* () {
          yield* edits.requireAdmin(member);
          const rows = yield* edits.rows(organisationId);
          const row = rows.get(id)?.initiative;
          if (!row) return yield* Effect.fail(problem(404, "Initiative not found."));
          if (inArchivedBranch(row, rows))
            return yield* Effect.fail(
              problem(409, "Unarchive the initiative branch before editing."),
            );
          const current = directFleetIds(row);
          const replacing = assignment !== null && typeof assignment === "object";
          if (replacing && assignment.version !== row.version)
            return yield* Effect.fail(
              problem(409, "The initiative version is stale.", row.version),
            );
          const requested = replacing
            ? assignment.fleetIds
            : assignment === null
              ? []
              : [assignment, ...current.filter((fleet) => fleet !== row.fleetId)];
          const ids = [...new Set(requested.map((fleet) => fleet.toLowerCase()))];
          const primary = ids[0] ?? null;
          const links = ids.slice(1).sort();
          for (const fleet of ids) {
            if (!(yield* edits.fleetExists(organisationId, fleet)))
              return yield* Effect.fail(problem(404, "Fleet not found."));
          }
          if (
            (!replacing && assignment !== row.fleetId) ||
            primary !== row.fleetId ||
            links.join() !== current.filter((fleet) => fleet !== row.fleetId).join()
          ) {
            // Updating the initiative row first serialises fleet-ownership reads with link writes.
            yield* edits.updateInitiative(organisationId, id, { fleetId: primary });
            yield* edits.replaceFleetLinks(organisationId, id, links);
          }
          return yield* edits.read(member, id);
        }),
      organisationId,
    );
  });
}

/**
 * Sets an initiative's channel text and adds or removes its members for an administrator, under
 * the version it was read at. A membership change records one audit row per person and bumps the
 * version once. Channel text alone bumps it too. Returns the channels and members afterwards.
 */
export function updateChannelsWith(
  store: InitiativeWriteStore,
  member: Member,
  id: string,
  payload: typeof ChannelChanges.Type,
) {
  return Effect.gen(function* () {
    if (member.role !== "admin")
      return yield* Effect.fail(
        problem(403, "Channel configuration requires organisation admin access."),
      );
    const { version, channels, addMemberUserIds, removeMemberUserIds } = payload;
    if (
      channels === undefined &&
      addMemberUserIds === undefined &&
      removeMemberUserIds === undefined
    ) {
      return yield* Effect.fail(problem(400, "Supply channel text or a membership change."));
    }
    const add = new Set(addMemberUserIds?.map((userId) => userId.toLowerCase()));
    const remove = new Set(removeMemberUserIds?.map((userId) => userId.toLowerCase()));
    if ([...add].some((userId) => remove.has(userId))) {
      return yield* Effect.fail(
        problem(400, "A user cannot be added and removed in the same request."),
      );
    }
    const organisationId = member.organisationId;
    return yield* store.transaction(
      (edits) =>
        Effect.gen(function* () {
          yield* edits.requireAdmin(member);
          const rows = yield* edits.rows(organisationId);
          const row = rows.get(id)?.initiative;
          if (!row) return yield* Effect.fail(problem(404, "Initiative not found."));
          if (row.version !== version)
            return yield* Effect.fail(
              problem(409, "The initiative version is stale.", row.version),
            );
          if (inArchivedBranch(row, rows))
            return yield* Effect.fail(
              problem(409, "Unarchive the initiative branch before editing."),
            );

          const before = new Map(
            (yield* edits.memberships(organisationId, id)).map(({ userId, role }) => [
              userId,
              role,
            ]),
          );
          const additions = [...add].filter((userId) => !before.has(userId));
          const removals = [...remove].filter((userId) => before.has(userId));
          if (!(yield* activeMembers(edits, organisationId, additions))) {
            return yield* Effect.fail(
              problem(400, "New memberships require active organisation members."),
            );
          }
          if (additions.length) yield* edits.insertMemberships(organisationId, id, additions);
          if (removals.length) yield* edits.deleteMemberships(organisationId, id, removals);
          const nextChannels = channels ?? row.channels;
          const changed =
            additions.length > 0 || removals.length > 0 || nextChannels !== row.channels;
          if (changed)
            yield* edits.updateInitiative(organisationId, id, { channels: nextChannels });
          const nextVersion = version + Number(changed);
          for (const userId of additions)
            yield* edits.audit(
              member,
              membershipAudit(id, userId, null, "contributor", nextVersion),
            );
          for (const [userId, role] of before)
            if (remove.has(userId))
              yield* edits.audit(member, membershipAudit(id, userId, role, null, nextVersion));
          return {
            id,
            channels: nextChannels,
            version: nextVersion,
            memberUserIds: [
              ...[...before.keys()].filter((userId) => !remove.has(userId)),
              ...additions,
            ].sort(),
          };
        }),
      organisationId,
    );
  });
}
