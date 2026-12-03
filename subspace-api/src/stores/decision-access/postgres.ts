import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import { Effect } from "effect";
import { approvalCandidates } from "../../approval-approvers";
import type { Database } from "../../db";
import type { Member } from "../../identity";
import { readableIssueIds, readableProjectIds } from "../../initiative-policy";
import { issueDocuments, issues, users } from "../../schema";
import type { ApprovalReads } from "./policy";

export function decisionApprovalReadsPostgres(
  db: (typeof Database)["Service"],
  member: Member,
): ApprovalReads {
  const org = member.organisationId;
  const scope = ({ documentId, issueId }: { documentId: string; issueId: string }) =>
    and(
      eq(issueDocuments.organisationId, org),
      eq(issueDocuments.id, documentId),
      eq(issueDocuments.issueId, issueId),
    );
  const type = { type: issueDocuments.type, documentTypeId: issueDocuments.documentTypeId };
  return {
    currentDocument: (projectId, { target, field }) =>
      db
        .select({ reference: issueDocuments.reference, ...type })
        .from(issueDocuments)
        .innerJoin(
          issues,
          and(
            eq(issues.organisationId, issueDocuments.organisationId),
            eq(issues.id, issueDocuments.issueId),
          ),
        )
        .where(
          and(
            scope(target),
            field === "designApproval"
              ? eq(issueDocuments.type, "design")
              : ne(issueDocuments.type, "design"),
            eq(issueDocuments.currentRevision, target.documentRevision),
            isNull(issueDocuments.archivedAt),
            eq(issues.projectId, projectId),
            isNull(issues.archivedAt),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    canReadTarget: (policy, target) =>
      db
        .select({ id: issueDocuments.id })
        .from(issueDocuments)
        .where(
          and(
            scope(target),
            inArray(issueDocuments.originalProjectId, readableProjectIds(db, member, policy)),
            inArray(issueDocuments.issueId, readableIssueIds(db, member, policy)),
          ),
        )
        .pipe(Effect.map(([row]) => Boolean(row))),
    isCandidate: (initiativeId, userId) =>
      approvalCandidates(db, member, initiativeId, userId).pipe(
        Effect.map((people) => people.length > 0),
      ),
    documentType: (target) =>
      db
        .select(type)
        .from(issueDocuments)
        .where(scope(target))
        .pipe(Effect.map(([row]) => row)),
    member: (id) =>
      db
        .select()
        .from(users)
        .where(and(eq(users.organisationId, org), eq(users.id, id)))
        .pipe(Effect.map(([row]) => row)),
  };
}
