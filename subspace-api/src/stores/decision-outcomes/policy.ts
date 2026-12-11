import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import type { DecisionChoices } from "../../decision-choices";
import type { Member } from "../../identity";
import { type CursorPosition, encodeCursor, readCursor } from "../../paging";
import { problem } from "../../problems";
import { dateTime } from "../../validation";
import { type ApprovalReads, canReadDecisionApproval } from "../decision-access/policy";
import {
  type initiativeAuthorisation,
  type InitiativePolicy,
  waitingForInitiative,
} from "../initiative-access/policy";

/** A pending outcome as either backend selects it. `cursorTime` is the position its cursor encodes. */
export type OutcomeRow = {
  readonly id: string;
  readonly identifier: string;
  readonly choices: typeof DecisionChoices.Type | null;
  readonly selectedOptionId: string | null;
  readonly hasAnswerNotes: boolean;
  readonly recordedByUserId: string;
  readonly status: "accepted" | "rejected";
  readonly version: number;
  readonly createdAt: Date;
  readonly cursorTime: string;
};

/** The pinned scope is the caller's initiative policy, or null when it sees every project. */
export type OutcomeSelection = {
  readonly fleetId: string;
  readonly limit: number;
  readonly anchor?: CursorPosition;
  readonly policy: InitiativePolicy | null;
};

export type OutcomeAcknowledgement = {
  readonly fleetId: string;
  readonly id: string;
  readonly version?: number;
  readonly policy: InitiativePolicy | null;
};

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** The store is bound to one caller and one transaction, so every read shares its snapshot. */
export type DecisionOutcomeStore = {
  readonly access: ReturnType<typeof initiativeAuthorisation>;
  readonly approvals: ApprovalReads;
  readonly lock: (organisationId: string) => Query<void>;
  readonly select: (query: OutcomeSelection) => Query<readonly OutcomeRow[]>;
  readonly acknowledge: (query: OutcomeAcknowledgement) => Query<number | undefined>;
};

/** Only the active rear admiral of the fleet reads or delivers its outcomes. */
function requireDispatch(member: Member, fleetId: string) {
  return member.active && member.agentRank === "rearAdmiral" && member.agentFleetId === fleetId
    ? Effect.void
    : Effect.fail(problem(403, "Use the active rear admiral identity for this fleet."));
}

function outcomeItem(row: OutcomeRow, exposeApproval: boolean) {
  const design = exposeApproval ? row.choices?.designApproval : undefined;
  return {
    id: row.id,
    identifier: row.identifier,
    recordedByUserId: row.recordedByUserId,
    status: row.status,
    version: row.version,
    createdAt: dateTime(row.createdAt),
    ...(exposeApproval && row.selectedOptionId && { selectedOptionId: row.selectedOptionId }),
    hasAnswerNotes: exposeApproval && row.hasAnswerNotes,
    ...(design && {
      designDocument: design.documentReference,
      designRevision: design.documentRevision,
      revisionNotes: design.revisionNotes,
    }),
  };
}

export function listDecisionOutcomesWith(
  store: DecisionOutcomeStore,
  member: Member,
  fleetId: string,
  { limit = 50, cursor }: { limit?: number; cursor?: string },
) {
  return Effect.gen(function* () {
    yield* requireDispatch(member, fleetId);
    const policy = yield* store.access.scoped(member);
    if (policy?.waiting) return yield* Effect.fail(waitingForInitiative());
    const anchor = yield* readCursor(cursor);
    const rows = yield* store.select({ fleetId, limit, anchor, policy });
    const selected = rows.slice(0, limit);
    const last = selected.at(-1);
    return {
      items: yield* Effect.forEach(selected, (row) =>
        Effect.map(canReadDecisionApproval(store.approvals, policy, row.choices), (expose) =>
          outcomeItem(row, expose),
        ),
      ),
      nextCursor: last && rows.length > limit ? encodeCursor(last.cursorTime, last.id) : null,
    };
  });
}

export function acknowledgeDecisionOutcomeWith(
  store: DecisionOutcomeStore,
  member: Member,
  fleetId: string,
  id: string,
  version?: number,
) {
  return Effect.gen(function* () {
    yield* requireDispatch(member, fleetId);
    yield* store.lock(member.organisationId);
    const actor = yield* store.access.currentScopedActor(member);
    yield* requireDispatch(actor, fleetId);
    const policy = yield* store.access.scoped(actor);
    const current = yield* store.acknowledge({ fleetId, id, policy, version });
    if (current === undefined)
      return yield* Effect.fail(problem(404, "Decision outcome was not found in this fleet."));
    if (version !== undefined && current !== version)
      return yield* Effect.fail(problem(409, "The decision outcome version is stale.", current));
  });
}
