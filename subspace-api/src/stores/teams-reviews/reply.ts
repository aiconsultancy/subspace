import { Effect, Schema } from "effect";
import type { Database } from "../../db";
import { approveDesign, notesLimit, requestDesignChanges } from "../../decision-constants";
import type { Member } from "../../identity";
import { Version } from "../../initiative-contract";
import { problem } from "../../problems";
import { Line, Paragraph, Uuid } from "../../validation";
import { canReadDecisionApproval } from "../decision-access/policy";
import type { DecisionWriteStore } from "../decision-writes/contract";
import { changeDecisionWith } from "../decision-writes/policy";
import { decisionWritesPostgres } from "../decision-writes/postgres";
import { decisionWritesSqlite } from "../decision-writes/sqlite";
import type {
  AppendSqliteIssueActivity,
  IssueActivityPublisher,
  SqliteIssueTransaction,
} from "../issue-activity/sqlite";

export const TeamsReply = Schema.Struct({
  projectId: Uuid,
  decisionId: Uuid,
  decisionVersion: Version,
  documentId: Uuid,
  designRevision: Version,
  tenantId: Uuid,
  conversationId: Line(500),
  approverObjectId: Uuid,
  requestMessageId: Line(500),
  replyMessageId: Line(500),
  observedAt: Schema.Int,
  optionId: Schema.Literals([approveDesign, requestDesignChanges]),
  revisionNotes: Schema.NullOr(Paragraph(notesLimit)),
}).check(
  Schema.makeFilter(
    (reply) =>
      reply.requestMessageId !== reply.replyMessageId &&
      (reply.optionId === approveDesign
        ? reply.revisionNotes === null
        : Boolean(reply.revisionNotes?.trim())),
  ),
);
export type TeamsReply = typeof TeamsReply.Type;

/** The verified member, review delivery and replay receipt share this transaction with the vote. */
function vote(store: DecisionWriteStore, member: Member, reply: TeamsReply) {
  return Effect.gen(function* () {
    if (!member.active || member.agentRank || member.service)
      return yield* Effect.fail(problem(403, "A person must answer this review."));
    yield* store.lockIssues();
    const row = yield* store.decision(reply.decisionId, reply.projectId);
    if (
      !row ||
      !(yield* canReadDecisionApproval(
        store.approvals,
        yield* store.authorisation.scoped(member),
        row.decision.choices,
      ))
    )
      return yield* Effect.fail(problem(404, "Decision not found."));
    const { decision, project } = row;
    const target = decision.choices?.designApproval;
    if (
      !target ||
      project.id !== reply.projectId.toLowerCase() ||
      decision.version !== reply.decisionVersion ||
      decision.status !== "proposed" ||
      target.documentId.toLowerCase() !== reply.documentId.toLowerCase() ||
      target.documentRevision !== reply.designRevision ||
      !(yield* store.approvals.hasDesignEvidence(target, true))
    )
      return yield* Effect.fail(problem(409, "The design review is no longer current."));

    // Native voting rechecks the current revision, project access, named reviewers and prior votes.
    yield* changeDecisionWith(
      store,
      member,
      decision.id,
      {
        status: reply.optionId === approveDesign ? "accepted" : "rejected",
        version: reply.decisionVersion,
        selectedOptionId: reply.optionId,
        revisionNotes: reply.revisionNotes ?? undefined,
      },
      { channel: "teams" },
    );
  });
}

export function votePostgres(tx: (typeof Database)["Service"], member: Member, reply: TeamsReply) {
  return vote(decisionWritesPostgres(tx, member), member, reply);
}

export function voteSqlite(
  tx: SqliteIssueTransaction,
  append: AppendSqliteIssueActivity,
  publish: IssueActivityPublisher,
  member: Member,
  reply: TeamsReply,
) {
  return vote(decisionWritesSqlite(tx, member, append, publish), member, reply);
}
