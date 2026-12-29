import { Schema } from "effect";
import { Ability } from "suco";
import {
  SUBSPACE_ERRORS,
  SUBSPACE_SECRETS,
  SubspaceDecision,
  SubspaceDecisionStatus,
  SubspaceReference,
} from "../_subspace/schemas.ts";

export class FindSubspaceDecisions extends Ability("find-subspace-decisions", {
  description:
    "List the decisions that a team recorded in Subspace, newest first. Look here before you make or propose a choice that others must know about. `project` is a key such as NAV, `issue` is an issue such as NAV-12, and `query` is a number such as D-00012, or words in the title or the texts. Set `mine` to get only those that are assigned to the user. A page has 50 decisions: to get the next one, give `next` as `after`.",
  effect: "reads",
  input: {
    project: Schema.optionalKey(SubspaceReference),
    issue: Schema.optionalKey(SubspaceReference),
    query: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(200))),
    status: Schema.optionalKey(SubspaceDecisionStatus),
    mine: Schema.optionalKey(Schema.Boolean),
    after: Schema.optionalKey(Schema.String),
  },
  output: {
    decisions: Schema.Array(SubspaceDecision),
    next: Schema.NullOr(Schema.String),
  },
  errors: SUBSPACE_ERRORS,
  secrets: SUBSPACE_SECRETS,
}) {}
