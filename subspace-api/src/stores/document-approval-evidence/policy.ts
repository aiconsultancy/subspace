import { Effect, Option, Schema } from "effect";
import { approveDesign, approveDocument, requestDesignChanges } from "../../decision-constants";
import { ApprovalProgress } from "../../human-approval-rules";
import type { Member } from "../../identity";
import { cursorAfter, cursorAnchor } from "../../paging";
import { problem } from "../../problems";
import { decisionStatuses } from "../../schema";
import { isUuid, NullableString, pageOf, Ref, Timestamp, Uuid } from "../../validation";
import { mayReadAnswerNotes } from "../decision-reads/contract";
import type { DocumentReadStore } from "../document-reads/contract";
import { requireRevisionRow } from "../document-reads/policy";
import { type AnswerRow, type approvalEvidenceReads } from "./queries";

const Outcome = Schema.Struct({
  answer: Schema.Literals(["approved", "changesRequested"]),
  answeredAt: Timestamp,
  answeredByUserId: Uuid,
  approvalProgress: Schema.NullOr(ApprovalProgress),
  answerNotes: NullableString,
  revisionNotes: NullableString,
});

export const RevisionApprovalEvidence = pageOf(
  Schema.Struct({
    decisionId: Uuid,
    identifier: Ref,
    projectId: Uuid,
    currentStatus: Schema.Literals(decisionStatuses),
    outcomes: Schema.Array(Outcome),
  }),
);

const decodeProgress = Schema.decodeUnknownOption(ApprovalProgress);
const decodeProgressText = Schema.decodeUnknownOption(Schema.fromJsonString(ApprovalProgress));

function answerEvidence(row: AnswerRow, approve: string, notes: boolean) {
  const approved =
    row.option === approve && (row.status === "accepted" || row.status === "superseded");
  const requested = row.option === requestDesignChanges && row.status === "rejected";
  if (!approved && !requested) return;

  const actor = approved ? row.acceptedBy : row.rejectedBy;
  const time = approved ? row.acceptedAt : row.rejectedAt;
  if (!actor || !isUuid(actor) || time === null) return;
  const date = new Date(time);
  if (!Number.isFinite(date.valueOf())) return;

  return {
    answer: approved ? "approved" : "changesRequested",
    answeredAt: date.toISOString(),
    answeredByUserId: actor.toLowerCase(),
    approvalProgress: Option.getOrNull(
      typeof row.progress === "string"
        ? decodeProgressText(row.progress)
        : decodeProgress(row.progress),
    ),
    answerNotes: notes ? row.answerNotes : null,
    revisionNotes: requested ? row.revisionNotes : null,
  } satisfies typeof Outcome.Type;
}

type EvidenceReads = ReturnType<typeof approvalEvidenceReads>;

export function revisionApprovalEvidenceWith(
  store: Pick<DocumentReadStore, "document" | "revisions">,
  reads: EvidenceReads,
  member: Member,
  reference: string,
  number: number,
  query: { readonly limit?: number; readonly cursor?: string },
) {
  return Effect.gen(function* () {
    const { doc } = yield* requireRevisionRow(store, reference, number);
    const target = {
      documentId: doc.id,
      issueId: doc.issueId,
      revision: number,
      design: doc.type === "design",
    };
    const scope = { org: member.organisationId, approvalDocument: doc.id, revision: number };
    const after = yield* cursorAnchor(scope, query.cursor);
    if (after !== undefined && !isUuid(after))
      return yield* Effect.fail(problem(400, "The cursor is invalid for these filters."));

    const limit = query.limit ?? 50;
    const rows = yield* reads.decisions(target, after, limit + 1);
    const decisions = rows.slice(0, limit);
    const ids = decisions.map(({ decisionId }) => decisionId);
    if (ids.length === 0) return { items: [], nextCursor: null };

    const snapshots = yield* reads.snapshots(target, ids);
    const history = Map.groupBy(snapshots, ({ decisionId }) => decisionId);
    const approve = target.design ? approveDesign : approveDocument;
    const actorIds = new Set<string>();
    const items = decisions.map((decision) => {
      const notes = mayReadAnswerNotes(member, { recordedById: decision.recordedById });
      const outcomes = new Map<string, typeof Outcome.Type>();
      for (const row of [...(history.get(decision.decisionId) ?? []), decision]) {
        const outcome = answerEvidence(row, approve, notes);
        if (!outcome) continue;

        // A supersession or restoration can save the same answer again.
        const key = `${outcome.answer}:${outcome.answeredAt}:${outcome.answeredByUserId}`;
        if (!outcomes.has(key)) outcomes.set(key, outcome);
        actorIds.add(outcome.answeredByUserId);
      }
      return {
        decisionId: decision.decisionId,
        identifier: decision.identifier,
        projectId: decision.projectId,
        currentStatus: decision.status,
        outcomes: [...outcomes.values()].reverse(),
      };
    });
    const humans = new Set(
      actorIds.size ? (yield* reads.humanIds([...actorIds])).map(({ id }) => id) : [],
    );
    const last = decisions.at(-1);
    return {
      items: items.map((item) => ({
        ...item,
        outcomes: item.outcomes.filter(({ answeredByUserId }) => humans.has(answeredByUserId)),
      })),
      nextCursor: last && rows.length > limit ? cursorAfter(scope, last.decisionId) : null,
    };
  });
}
