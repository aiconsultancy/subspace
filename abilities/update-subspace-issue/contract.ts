import { Schema } from "effect";
import { Ability } from "suco";
import {
  SUBSPACE_ERRORS,
  SUBSPACE_SECRETS,
  SubspaceAgent,
  SubspaceIssue,
  SubspacePriority,
  SubspaceReference,
  SubspaceSummary,
  SubspaceText,
  SubspaceTitle,
} from "../_subspace/schemas.ts";

/** The project of the issue has no state with this name. */
export class SubspaceStateNotFound extends Schema.TaggedError<SubspaceStateNotFound>()(
  "SubspaceStateNotFound",
  { state: Schema.String, states: Schema.Array(Schema.String) },
) {}

/** Nobody has this username. */
export class SubspaceUserNotFound extends Schema.TaggedError<SubspaceUserNotFound>()(
  "SubspaceUserNotFound",
  { username: Schema.String },
) {}

export class UpdateSubspaceIssue extends Ability("update-subspace-issue", {
  description:
    "Change an issue of Subspace, such as NAV-12. Only the fields that you give change. `version` is the one that you read: if another person changed the issue after that, this fails with status 409, so read it again. `state` is the name of a state of the project, such as In progress. `assignee` is the username of a person or an agent, or `me`, and `null` removes it: an agent of a fleet starts to work on an issue that it gets, so ask the user first. `description` replaces the whole text. `agent` is your exact model and version.",
  effect: "writes",
  input: {
    issue: SubspaceReference,
    version: Schema.Int,
    title: Schema.optionalKey(SubspaceTitle),
    summary: Schema.optionalKey(SubspaceSummary),
    description: Schema.optionalKey(SubspaceText),
    state: Schema.optionalKey(Schema.NonEmptyString),
    priority: Schema.optionalKey(SubspacePriority),
    assignee: SubspaceReference.pipe(Schema.NullOr, Schema.optionalKey),
    parent: SubspaceReference.pipe(Schema.NullOr, Schema.optionalKey),
    agent: Schema.optionalKey(SubspaceAgent),
  },
  output: SubspaceIssue.fields,
  errors: [...SUBSPACE_ERRORS, SubspaceStateNotFound, SubspaceUserNotFound],
  secrets: SUBSPACE_SECRETS,
}) {}
