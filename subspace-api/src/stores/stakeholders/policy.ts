import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import type { Member } from "../../identity";
import type { EditStakeholder, NewStakeholder } from "../../initiative-contract";
import { problem } from "../../problems";
import type { initiativeStakeholders } from "../../schema";
import type { AuditFields } from "../audit/contract";
import { readInitiativeWith, stakeholderDto } from "../initiative-reads/reads";

export type StakeholderChange =
  | { create: typeof NewStakeholder.Type }
  | { id: string; edit: typeof EditStakeholder.Type }
  | { id: string; remove: true };

type Row = typeof initiativeStakeholders.$inferSelect;
type Initiative = Effect.Success<ReturnType<typeof readInitiativeWith>>;
type Query<A, E = never> = Effect.Effect<A, EffectDrizzleQueryError | E>;

/**
 * The reads and writes one stakeholder change makes in one transaction. The caller holds the
 * organisation's write lock from `lock` to commit. `visible` and `requireAdmin` run the same
 * checks the initiative read and the scoped administrator rule run for every other write.
 */
export type StakeholderStore = {
  readonly lock: () => Query<void>;
  readonly visible: (initiativeId: string) => Query<Initiative, ReturnType<typeof problem<404>>>;
  readonly requireAdmin: () => Query<
    void,
    ReturnType<typeof problem<403>> | ReturnType<typeof problem<404>>
  >;
  readonly activeHuman: (userId: string) => Query<boolean>;
  readonly find: (initiativeId: string, id: string) => Query<Row | undefined>;
  readonly remove: (initiativeId: string, id: string) => Query<void>;
  readonly create: (
    initiativeId: string,
    input: typeof NewStakeholder.Type,
  ) => Query<Row | undefined>;
  readonly edit: (
    initiativeId: string,
    id: string,
    input: typeof EditStakeholder.Type,
  ) => Query<Row | undefined>;
  readonly audit: (fields: AuditFields) => Query<void>;
};

export type StakeholderReads = Pick<StakeholderStore, "visible" | "find">;

export function getStakeholderWith(store: StakeholderReads, initiativeId: string, id: string) {
  return Effect.gen(function* () {
    yield* store.visible(initiativeId.toLowerCase());
    const row = yield* store.find(initiativeId.toLowerCase(), id.toLowerCase());
    if (!row) return yield* Effect.fail(problem(404, "Stakeholder not found."));
    return stakeholderDto(row);
  });
}

export function changeStakeholderWith(
  store: StakeholderStore,
  member: Member,
  initiativeIdentifier: string,
  change: StakeholderChange,
) {
  return Effect.gen(function* () {
    const initiativeId = initiativeIdentifier.toLowerCase();
    const target = "id" in change ? { ...change, id: change.id.toLowerCase() } : change;
    yield* store.lock();
    const initiative = yield* store.visible(initiativeId);
    yield* store.requireAdmin();
    if (member.agentRank || (member.role !== "admin" && initiative.ownerId !== member.id))
      return yield* Effect.fail(
        problem(
          403,
          "Stakeholder changes require the initiative owner or an organisation administrator.",
        ),
      );
    if (initiative.archived || initiative.ancestorArchived)
      return yield* Effect.fail(
        problem(409, "Unarchive the initiative branch before changing stakeholders."),
      );
    const stored =
      "id" in target ? initiative.stakeholders.find((row) => row.id === target.id) : undefined;
    if ("id" in target && !stored)
      return yield* Effect.fail(problem(404, "Stakeholder not found."));
    if ("remove" in target) {
      yield* store.remove(initiativeId, target.id);
      yield* store.audit({
        action: "initiativeStakeholderDeleted",
        entityType: "InitiativeStakeholder",
        entityId: target.id,
        summary: "Removed an initiative stakeholder.",
        changes: { initiativeId, userId: stored!.userId },
      });
      return stakeholderDto({ ...stored!, organisationId: member.organisationId, initiativeId });
    }
    if ("edit" in target && !Object.keys(target.edit).length)
      return yield* Effect.fail(problem(400, "Supply a stakeholder field to update."));
    const values = "create" in target ? target.create : { ...stored!, ...target.edit };
    if (!values.slackHandle && !values.teamsHandle)
      return yield* Effect.fail(problem(400, "Supply at least one Slack or Teams handle."));
    const userId = ("create" in target ? target.create : target.edit).userId;
    if (userId && !(yield* store.activeHuman(userId)))
      return yield* Effect.fail(problem(400, "Choose an active human in this organisation."));
    const row =
      "create" in target
        ? yield* store.create(initiativeId, target.create)
        : yield* store.edit(initiativeId, target.id, target.edit);
    if (!row) return yield* Effect.fail(problem(500, "The stakeholder could not be saved."));
    yield* store.audit({
      action: "create" in target ? "initiativeStakeholderCreated" : "initiativeStakeholderUpdated",
      entityType: "InitiativeStakeholder",
      entityId: row.id,
      summary: "Changed an initiative stakeholder.",
      changes: { initiativeId, previousUserId: stored?.userId ?? null, userId: row.userId },
    });
    return stakeholderDto(row);
  });
}
