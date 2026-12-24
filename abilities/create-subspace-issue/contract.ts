import { Ability } from "suco";
import {
  NewSubspaceIssue,
  SUBSPACE_ERRORS,
  SUBSPACE_SECRETS,
  SubspaceIssue,
} from "../_subspace/schemas.ts";

export class CreateSubspaceIssue extends Ability("create-subspace-issue", {
  description:
    "Create an issue in a project of Subspace. First look with `find-subspace-issues` if there is one for this work. `project` is the key, such as NAV. `summary` says in one line what the issue is for, and `description` is Markdown. `type` is `issue` if you do not give it, and `tracker` for one that groups others. `parent` puts it below a tracker, such as the tracker `General updates` that each project has. `agent` is your exact model and version: Subspace shows it, because you write in the name of the user. After `SubspaceUnavailable` the issue can exist, so look before you try again.",
  effect: "writes",
  input: NewSubspaceIssue.fields,
  output: SubspaceIssue.fields,
  errors: SUBSPACE_ERRORS,
  secrets: SUBSPACE_SECRETS,
}) {}
