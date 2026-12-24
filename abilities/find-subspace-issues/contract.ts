import { Schema } from "effect";
import { Ability } from "suco";
import {
  SUBSPACE_ERRORS,
  SUBSPACE_SECRETS,
  SubspaceIssue,
  SubspaceReference,
} from "../_subspace/schemas.ts";

export class FindSubspaceIssues extends Ability("find-subspace-issues", {
  description:
    "List the issues of Subspace, open and closed, newest first. `project` is the key in its issue numbers, such as NAV. `query` is a text in the number, title, summary or description. Set `openOnly` to leave out the completed, canceled and duplicate ones, and `mine` to get only those that are assigned to the user. `parent` gives the issues of a tracker. Before filing, set `includeArchived` and omit `openOnly`. Set `type` to `tracker` to search trackers. A page has 50 issues: to get the next one, give `next` as `after`.",
  effect: "reads",
  input: {
    project: Schema.optionalKey(SubspaceReference),
    query: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(200))),
    includeArchived: Schema.optionalKey(Schema.Boolean),
    type: Schema.optionalKey(SubspaceIssue.fields.type),
    openOnly: Schema.optionalKey(Schema.Boolean),
    mine: Schema.optionalKey(Schema.Boolean),
    parent: Schema.optionalKey(SubspaceReference),
    after: Schema.optionalKey(Schema.String),
  },
  output: {
    issues: Schema.Array(SubspaceIssue),
    next: Schema.NullOr(Schema.String),
  },
  errors: SUBSPACE_ERRORS,
  secrets: SUBSPACE_SECRETS,
}) {}
