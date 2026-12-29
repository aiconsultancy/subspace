import { Ability } from "suco";
import {
  NewSubspaceIssue,
  WRITE_ERRORS,
  SUBSPACE_SECRETS,
  SubspaceIssue,
} from "../_subspace/schemas.ts";

export class CreateSubspaceIssue extends Ability("create-subspace-issue", {
  description:
    "Create an issue in a project of Subspace. Search first with `find-subspace-issues` and `includeArchived` true. `project` is the key, such as NAV. `summary` says in one line what the issue is for, and `description` is Markdown. `type` is `issue` if you do not give it, and `tracker` for one that groups others. Give the tracker key, such as NAV-12, in `parent`. `agent` is your exact model and version: Subspace shows it, because you write in the name of the user. After `SubspaceUnavailable` the issue can exist, so look before you try again.",
  effect: "writes",
  input: NewSubspaceIssue.fields,
  output: SubspaceIssue.fields,
  errors: WRITE_ERRORS,
  secrets: SUBSPACE_SECRETS,
}) {}
