import { Effect } from "effect";
import { problem } from "../../problems";
import type { IssueEditRow } from "./contract";

export const requireIssueActive = (
  issue: Pick<IssueEditRow, "archivedAt">,
  project: { readonly archivedAt: Date | null },
) =>
  issue.archivedAt || project.archivedAt
    ? Effect.fail(problem(409, "Unarchive the issue and project before editing."))
    : Effect.void;

export const requireIssueVersion = (issue: Pick<IssueEditRow, "version">, version: number) =>
  issue.version === version
    ? Effect.void
    : Effect.fail(problem(409, "The issue version is stale.", issue.version));
