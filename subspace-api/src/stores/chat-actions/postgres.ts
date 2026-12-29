import type { Database } from "../../db";
import { decisionWritesPostgres } from "../decision-writes/postgres";
import { issueCreatePostgres } from "../issue-create/postgres";
import { documentWritesPostgres } from "../issue-document-writes/postgres";
import { projectRosterEditsPostgres } from "../project-members/postgres";
import { chatActions } from "./policy";

export function chatActionsPostgres(tx: (typeof Database)["Service"]) {
  return chatActions({
    issues: (member) => issueCreatePostgres(tx, member),
    documents: (member) => documentWritesPostgres(tx, member),
    decisions: (member) => decisionWritesPostgres(tx, member),
    roster: projectRosterEditsPostgres(tx, false),
  });
}
