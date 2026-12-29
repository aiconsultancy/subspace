import { Schema } from "effect";
import { Ability } from "suco";
import {
  SUBSPACE_ERRORS,
  SUBSPACE_SECRETS,
  SubspaceProject,
  SubspaceProjectStatus,
} from "../_subspace/schemas.ts";

export class FindSubspaceProjects extends Ability("find-subspace-projects", {
  description:
    "List the projects of Subspace, with their status and health. Use it to find the `key` of a project, such as NAV, that the other Subspace abilities need. `query` is a text in the key or the name. A page has 50 projects: to get the next one, give `next` as `after`.",
  effect: "reads",
  input: {
    query: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(200))),
    status: Schema.optionalKey(SubspaceProjectStatus),
    after: Schema.optionalKey(Schema.String),
  },
  output: {
    projects: Schema.Array(SubspaceProject),
    next: Schema.NullOr(Schema.String),
  },
  errors: SUBSPACE_ERRORS,
  secrets: SUBSPACE_SECRETS,
}) {}
