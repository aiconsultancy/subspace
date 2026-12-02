import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { canReadApprovalTarget } from "./decisions";
import { Database } from "./db";
import type { Member } from "./identity";
import {
  currentInitiativeActor,
  initiativeMode,
  readableProjectIds,
  scopedInitiativePolicy,
  waitingForInitiative,
} from "./initiative-policy";
import { lockInitiativeWrites } from "./organisation-lock";
import { cursorTime, encodeCursor, readCursor } from "./paging";
import { problem } from "./problems";
import { decisionOutcomes, decisions, users } from "./schema";
import { dateTime, Timestamp, Uuid } from "./validation";

export const DecisionOutcome = Schema.Struct({
  id: Uuid,
  identifier: Schema.String,
  recordedByUserId: Uuid,
  status: Schema.Literals(["accepted", "rejected"]),
  createdAt: Timestamp,
  designDocument: Schema.optional(Schema.String),
  designRevision: Schema.optional(Schema.Int),
  selectedOptionId: Schema.optional(Schema.String),
  answerNotes: Schema.optional(Schema.String),
  revisionNotes: Schema.optional(Schema.String),
});

function canDispatch(member: Member, fleetId: string) {
  return member.active && member.agentRank === "rearAdmiral" && member.agentFleetId === fleetId;
}

function scope(member: Member, fleetId: string) {
  return and(
    eq(decisionOutcomes.organisationId, member.organisationId),
    eq(decisionOutcomes.fleetId, fleetId),
  );
}

export function listDecisionOutcomes(
  member: Member,
  fleetId: string,
  query: { limit?: number; cursor?: string },
) {
  return Effect.flatMap(Database, (db) =>
    db.transaction(
      (tx) =>
        Effect.gen(function* () {
          if (!canDispatch(member, fleetId)) {
            return yield* Effect.fail(
              problem(403, "Use the active rear admiral identity for this fleet."),
            );
          }
          const policy = yield* scopedInitiativePolicy(tx, member);
          if (policy?.waiting) return yield* Effect.fail(waitingForInitiative());
          const { limit = 50, cursor } = query;
          const anchor = yield* readCursor(cursor);
          const rows = yield* tx
            .select({
              id: decisionOutcomes.decisionId,
              identifier: decisions.identifier,
              choices: decisions.choices,
              selectedOptionId: decisions.selectedOptionId,
              answerNotes: decisions.answerNotes,
              recordedByUserId: decisionOutcomes.recordedById,
              status: decisionOutcomes.status,
              createdAt: decisionOutcomes.createdAt,
              cursorTime: cursorTime(decisionOutcomes.createdAt),
            })
            .from(decisionOutcomes)
            .innerJoin(
              decisions,
              and(
                eq(decisions.organisationId, decisionOutcomes.organisationId),
                eq(decisions.id, decisionOutcomes.decisionId),
              ),
            )
            .innerJoin(
              users,
              and(
                eq(users.organisationId, decisionOutcomes.organisationId),
                eq(users.id, decisionOutcomes.recordedById),
                eq(users.agentFleetId, decisionOutcomes.fleetId),
              ),
            )
            .where(
              and(
                scope(member, fleetId),
                policy
                  ? inArray(decisions.projectId, readableProjectIds(tx, member, policy))
                  : undefined,
                eq(decisionOutcomes.recordedByRank, "captain"),
                eq(users.active, true),
                eq(users.agentRank, "captain"),
                isNull(decisionOutcomes.deliveredAt),
                anchor
                  ? sql`(${decisionOutcomes.createdAt}, ${decisionOutcomes.decisionId}) < (${anchor.time}::timestamptz, ${anchor.id}::uuid)`
                  : undefined,
              ),
            )
            .orderBy(desc(decisionOutcomes.createdAt), desc(decisionOutcomes.decisionId))
            .limit(limit + 1);
          const selected = rows.slice(0, limit);
          const last = selected.at(-1);
          return {
            items: yield* Effect.forEach(selected, (row) =>
              Effect.gen(function* () {
                const exposeApproval = yield* canReadApprovalTarget(
                  tx,
                  member,
                  policy,
                  row.choices,
                );
                const design = exposeApproval ? row.choices?.designApproval : undefined;
                return {
                  id: row.id,
                  identifier: row.identifier,
                  recordedByUserId: row.recordedByUserId,
                  status: row.status,
                  createdAt: dateTime(row.createdAt),
                  ...(exposeApproval &&
                    row.selectedOptionId && { selectedOptionId: row.selectedOptionId }),
                  ...(exposeApproval && row.answerNotes && { answerNotes: row.answerNotes }),
                  ...(design && {
                    designDocument: design.documentReference,
                    designRevision: design.documentRevision,
                    revisionNotes: design.revisionNotes,
                  }),
                };
              }),
            ),
            nextCursor: last && rows.length > limit ? encodeCursor(last.cursorTime, last.id) : null,
          };
        }),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    ),
  );
}

export function acknowledgeDecisionOutcome(member: Member, fleetId: string, id: string) {
  return Effect.gen(function* () {
    if (!canDispatch(member, fleetId)) {
      return yield* Effect.fail(
        problem(403, "Use the active rear admiral identity for this fleet."),
      );
    }
    const db = yield* Database;
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        yield* lockInitiativeWrites(tx, member.organisationId);
        const mode = yield* initiativeMode(tx, member);
        const actor = mode === "scoped" ? yield* currentInitiativeActor(tx, member) : member;
        if (!canDispatch(actor, fleetId))
          return yield* Effect.fail(
            problem(403, "Use the active rear admiral identity for this fleet."),
          );
        const policy = yield* scopedInitiativePolicy(tx, actor);
        const readable = policy
          ? tx
              .select({ id: decisions.id })
              .from(decisions)
              .where(
                and(
                  eq(decisions.organisationId, actor.organisationId),
                  inArray(decisions.projectId, readableProjectIds(tx, actor, policy)),
                ),
              )
          : undefined;
        const [matched] = yield* tx
          .update(decisionOutcomes)
          .set({ deliveredAt: sql`coalesce(${decisionOutcomes.deliveredAt}, now())` })
          .where(
            and(
              scope(member, fleetId),
              eq(decisionOutcomes.decisionId, id),
              readable ? inArray(decisionOutcomes.decisionId, readable) : undefined,
              eq(decisionOutcomes.recordedByRank, "captain"),
            ),
          )
          .returning({ id: decisionOutcomes.decisionId });
        if (!matched)
          return yield* Effect.fail(problem(404, "Decision outcome was not found in this fleet."));
      }),
    );
  });
}
