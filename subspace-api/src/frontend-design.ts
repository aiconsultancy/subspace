import { type Database } from "./db";
import { type Member } from "./identity";
import type { issues } from "./schema";
import { hasFrontendLabelWith, requireFrontendDesignWith } from "./stores/human-approvals/policy";
import { humanApprovalStorePostgres } from "./stores/human-approvals/postgres";

export { frontendDesignApprovalRequired } from "./stores/human-approvals/policy";

type Db = (typeof Database)["Service"];
type Issue = Pick<typeof issues.$inferSelect, "id" | "projectId">;

export function hasFrontendLabel(db: Db, member: Member, labelIds: readonly string[]) {
  return hasFrontendLabelWith(humanApprovalStorePostgres(db, member), labelIds);
}

export function issueLabelIds(db: Db, member: Member, issueId: string) {
  return humanApprovalStorePostgres(db, member).issueLabelIds(issueId);
}

export function requireFrontendDesign(
  db: Db,
  member: Member,
  issue: Issue,
  nextLabels: readonly string[],
  lockEvidence = true,
) {
  return requireFrontendDesignWith(
    humanApprovalStorePostgres(db, member),
    issue,
    nextLabels,
    lockEvidence,
  );
}
