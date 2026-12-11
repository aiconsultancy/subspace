import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import { approveDesign, requestDesignChanges } from "../../decision-constants";
import type { ApprovalIssue } from "./contract";

export function humanApprovalDesignOutcomeQuery(
  {
    decisionIssues,
    decisions,
    users,
  }: Pick<typeof postgres | typeof sqlite, "decisionIssues" | "decisions" | "users">,
  organisationId: string,
) {
  return {
    decisionJoin: and(
      eq(decisions.organisationId, decisionIssues.organisationId),
      eq(decisions.id, decisionIssues.decisionId),
    ),
    answererJoin: and(
      eq(users.organisationId, decisions.organisationId),
      eq(users.id, sql`coalesce(${decisions.acceptedByUserId}, ${decisions.rejectedByUserId})`),
    ),
    eligible: (issue: ApprovalIssue) =>
      and(
        eq(decisionIssues.organisationId, organisationId),
        eq(decisionIssues.issueId, issue.id),
        eq(decisions.projectId, issue.projectId),
        or(
          and(eq(decisions.status, "accepted"), eq(decisions.selectedOptionId, approveDesign)),
          and(
            eq(decisions.status, "rejected"),
            eq(decisions.selectedOptionId, requestDesignChanges),
          ),
        ),
        isNull(users.agentRank),
      ),
    order: [
      sql`coalesce(${decisions.acceptedAt}, ${decisions.rejectedAt}) desc nulls first`,
      desc(decisions.id),
    ],
  };
}
