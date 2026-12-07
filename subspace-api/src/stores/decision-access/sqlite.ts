import { humanApprovalReadsSqlite } from "../human-approvals/sqlite";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { approvalCandidatesSqlite } from "../../approval-approvers";
import type { SqliteDatabase } from "../../db/sqlite";
import { issueDocuments, issues, users } from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { readableIssueIdsSqlite, readableProjectIdsSqlite } from "../initiative-access/sqlite";
import { type ApprovalTargetRef, approvalTargetQueries } from "./query";
import { hasDesignApprovalEvidenceWith } from "../human-approvals/policy";
import type { ApprovalReads } from "./policy";

const target = approvalTargetQueries({ issueDocuments, issues });

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
function stored<T extends ApprovalTargetRef>(ref: T): T {
  return { ...ref, documentId: ref.documentId.toLowerCase(), issueId: ref.issueId.toLowerCase() };
}

export function decisionApprovalReadsSqlite(
  db: Pick<SqliteDatabase, "all" | "select">,
  member: Member,
): ApprovalReads {
  const org = member.organisationId;
  return {
    hasDesignEvidence: (ref, lock) =>
      hasDesignApprovalEvidenceWith(humanApprovalReadsSqlite(db, member), stored(ref), lock),
    currentDocument: (projectId, { target: ref, field }) =>
      db
        .select({ reference: target.reference, ...target.type })
        .from(issueDocuments)
        .innerJoin(issues, target.issueJoin)
        .where(target.current(org, projectId, stored(ref), field))
        .pipe(Effect.map(([row]) => row)),
    canReadTarget: (policy, ref) =>
      db
        .select({ id: issueDocuments.id })
        .from(issueDocuments)
        .where(
          and(
            target.scope(org, stored(ref)),
            target.visible(
              readableProjectIdsSqlite(member, policy),
              readableIssueIdsSqlite(member, policy),
            ),
          ),
        )
        .pipe(Effect.map(([row]) => Boolean(row))),
    isCandidate: (initiativeId, userId, projectId) =>
      approvalCandidatesSqlite(db, member, initiativeId, userId, projectId).pipe(
        Effect.map((people) => people.length > 0),
      ),
    documentType: (ref) =>
      db
        .select(target.type)
        .from(issueDocuments)
        .where(target.scope(org, stored(ref)))
        .pipe(Effect.map(([row]) => row)),
    member: (id) =>
      db
        .select()
        .from(users)
        .where(and(eq(users.organisationId, org), eq(users.id, id)))
        .pipe(Effect.map(([row]) => row)),
  };
}
