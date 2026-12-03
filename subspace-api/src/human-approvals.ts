import { Effect, Schema } from "effect";
import { Database } from "./db";
import { onBackend } from "./db/selected";
import { sqliteReadSnapshot } from "./db/sqlite";
import { approvalType } from "./document-approval-policy";
import type { Member } from "./identity";
import { readIssue } from "./issues";
import { problem } from "./problems";
import { readProject } from "./projects";
import type { projects } from "./schema";
import { humanApprovalStorePostgres } from "./stores/human-approvals/postgres";
import {
  ApprovalItem,
  clearHumanApprovalReadinessWith,
  readHumanApprovalStatusWith,
  reconcileHumanApprovalReadinessWith,
  requireHumanApprovalsWith,
} from "./stores/human-approvals/policy";
import { humanApprovalReadsSqlite } from "./stores/human-approvals/sqlite";
import { sqliteInitiativeAuthorisation } from "./stores/initiative-access/sqlite";
import { type SqliteIssueTransaction } from "./stores/issue-activity/sqlite";
import { lookupIssueSqlite } from "./stores/issue-lookup/sqlite";
import { lookupProjectSqlite } from "./stores/project-lookup/sqlite";

type Db = (typeof Database)["Service"];
type Issue = { id: string; projectId: string };
type Project = Pick<
  typeof projects.$inferSelect,
  "requiredHumanApprovalTypes" | "requireFrontendDesignApproval"
>;

export const HumanApprovalStatus = Schema.Struct({
  items: Schema.Array(ApprovalItem),
  allMet: Schema.Boolean,
  frontendDesignRequired: Schema.Boolean,
});

export function appliesTo(
  document: { type: string; documentTypeId: string | null },
  project: Project,
) {
  return project.requiredHumanApprovalTypes.includes(approvalType(document));
}

export function requireHumanApprovals(
  db: Db,
  member: Member,
  issue: Issue,
  project: Project,
  labels: readonly string[] = [],
) {
  return requireHumanApprovalsWith(humanApprovalStorePostgres(db, member), issue, project, labels);
}

export function clearHumanApprovalReadiness(db: Db, member: Member, issueId: string) {
  return clearHumanApprovalReadinessWith(humanApprovalStorePostgres(db, member), issueId);
}

export function reconcileHumanApprovalReadiness(
  db: Db,
  member: Member,
  project: Project & { id: string },
) {
  return reconcileHumanApprovalReadinessWith(humanApprovalStorePostgres(db, member), project);
}

function approvalTargetSqlite(tx: SqliteIssueTransaction, member: Member, reference: string) {
  return Effect.gen(function* () {
    const issue = yield* lookupIssueSqlite(tx, member.organisationId, reference);
    if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
    const policy = yield* sqliteInitiativeAuthorisation(tx).scoped(member);
    const found = yield* lookupProjectSqlite(tx, member.organisationId, issue.projectId, policy);
    if (!found) return yield* Effect.fail(problem(404, "Issue not found."));
    return { issue, project: found.project };
  });
}

export function humanApprovalStatus(member: Member, reference: string) {
  return onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          Effect.flatMap(readIssue(tx, member, reference), (issue) =>
            readHumanApprovalStatus(tx, member, issue),
          ),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          Effect.gen(function* () {
            const { issue, project } = yield* approvalTargetSqlite(tx, member, reference);
            return yield* readHumanApprovalStatusWith(
              humanApprovalReadsSqlite(tx, member),
              issue,
              project,
            );
          }),
        ),
      ),
  });
}

export function readHumanApprovalStatus(db: Db, member: Member, issue: Issue) {
  return Effect.gen(function* () {
    const { project } = yield* readProject(db, member, issue.projectId);
    return yield* readHumanApprovalStatusWith(
      humanApprovalStorePostgres(db, member),
      issue,
      project,
    );
  });
}
