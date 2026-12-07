import { humanApprovalStorePostgres } from "../human-approvals/postgres";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { approvalCandidates } from "../../approval-approvers";
import type { Database } from "../../db";
import type { Member } from "../../identity";
import { readableIssueIds, readableProjectIds } from "../../initiative-policy";
import { issueDocuments, issues, users } from "../../schema";
import { approvalTargetQueries } from "./query";
import { hasDesignApprovalEvidenceWith } from "../human-approvals/policy";
import type { ApprovalReads } from "./policy";

const target = approvalTargetQueries({ issueDocuments, issues });

export function decisionApprovalReadsPostgres(
  db: (typeof Database)["Service"],
  member: Member,
): ApprovalReads {
  const org = member.organisationId;
  return {
    hasDesignEvidence: (ref, lock) =>
      hasDesignApprovalEvidenceWith(humanApprovalStorePostgres(db, member), ref, lock),
    currentDocument: (projectId, { target: ref, field }) =>
      db
        .select({ reference: target.reference, ...target.type })
        .from(issueDocuments)
        .innerJoin(issues, target.issueJoin)
        .where(target.current(org, projectId, ref, field))
        .pipe(Effect.map(([row]) => row)),
    canReadTarget: (policy, ref) =>
      db
        .select({ id: issueDocuments.id })
        .from(issueDocuments)
        .where(
          and(
            target.scope(org, ref),
            target.visible(readableProjectIds(member, policy), readableIssueIds(member, policy)),
          ),
        )
        .pipe(Effect.map(([row]) => Boolean(row))),
    isCandidate: (initiativeId, userId, projectId) =>
      approvalCandidates(db, member, initiativeId, userId, projectId).pipe(
        Effect.map((people) => people.length > 0),
      ),
    documentType: (ref) =>
      db
        .select(target.type)
        .from(issueDocuments)
        .where(target.scope(org, ref))
        .pipe(Effect.map(([row]) => row)),
    member: (id) =>
      db
        .select()
        .from(users)
        .where(and(eq(users.organisationId, org), eq(users.id, id)))
        .pipe(Effect.map(([row]) => row)),
  };
}
