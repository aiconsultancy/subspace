import { Schema } from "effect";
import { Ability } from "suco";
import { NewSubspaceIssue, SUBSPACE_ERRORS, SubspaceIssue } from "../_subspace/schemas.ts";
import { CreateSubspaceIssue } from "../create-subspace-issue/contract.ts";
import { FindSubspaceIssues } from "../find-subspace-issues/contract.ts";

export class EnsureSubspaceIssue extends Ability("ensure-subspace-issue", {
  description:
    "Get the open issue with this title in a project of Subspace, or create it if there is none. Use it to report a problem that can occur again: matching ignores case and concurrent calls can create duplicates. First search closed and archived work as well. The input is the same as that of `create-subspace-issue`.",
  effect: "writes",
  input: NewSubspaceIssue.fields,
  output: { issue: SubspaceIssue, created: Schema.Boolean },
  errors: SUBSPACE_ERRORS,
  uses: [FindSubspaceIssues, CreateSubspaceIssue],
}) {}
