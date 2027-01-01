import { Effect } from "effect";
import { decisionWritesSqlite } from "../decision-writes/sqlite";
import type {
  AppendSqliteIssueActivity,
  IssueActivityPublisher,
  SqliteIssueTransaction,
} from "../issue-activity/sqlite";
import { issueCreateSqlite } from "../issue-create/sqlite";
import { documentWritesSqlite } from "../issue-document-writes/sqlite";
import { projectRosterEditsSqlite } from "../project-members/sqlite";
import { chatActions } from "./policy";

export function chatActionsSqlite(
  tx: SqliteIssueTransaction,
  append: AppendSqliteIssueActivity,
  publishAfterCommit: IssueActivityPublisher,
) {
  return chatActions({
    issues: (member) => issueCreateSqlite(tx, member, append, publishAfterCommit),
    documents: (member) => documentWritesSqlite(tx, member, append, publishAfterCommit),
    decisions: (member) => decisionWritesSqlite(tx, member, append, publishAfterCommit),
    roster: projectRosterEditsSqlite(tx, Effect.void),
  });
}
