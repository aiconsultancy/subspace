import { Schema } from "effect";
import { Ability } from "suco";
import {
  WRITE_ERRORS,
  SUBSPACE_SECRETS,
  SubspaceAgent,
  SubspaceDecision,
  SubspaceDecisionOption,
  SubspaceReference,
  SubspaceText,
  SubspaceTitle,
} from "../_subspace/schemas.ts";

export class ProposeSubspaceDecision extends Ability("propose-subspace-decision", {
  description:
    "Propose a decision for the signed-in person to answer, even without linked issues. Check for existing decisions first. Give the question in `title`, recommendation in `decision`, alternatives in `choices` and main issue first in `issues`. Give your exact model and version in `agent`. Show the identifier and wait for acceptance before acting. Check for an existing proposal after an uncertain response.",
  effect: "writes",
  input: {
    project: SubspaceReference,
    title: SubspaceTitle,
    decision: SubspaceText,
    context: Schema.optionalKey(SubspaceText),
    why: Schema.optionalKey(SubspaceText),
    alternatives: Schema.optionalKey(SubspaceText),
    implications: Schema.optionalKey(SubspaceText),
    choices: Schema.optionalKey(
      Schema.Struct({
        options: Schema.Array(SubspaceDecisionOption).check(
          Schema.isMinLength(2),
          Schema.isMaxLength(10),
        ),
        /** The `id` of the option that you recommend. */
        recommended: Schema.String,
      }).check(
        Schema.makeFilter(
          ({ options, recommended }) =>
            options.some(({ id }) => id === recommended) ||
            "Expected `recommended` to be the `id` of an option",
        ),
      ),
    ),
    issues: Schema.optionalKey(Schema.Array(SubspaceReference).check(Schema.isMaxLength(100))),
    agent: Schema.optionalKey(SubspaceAgent),
  },
  output: SubspaceDecision.fields,
  errors: WRITE_ERRORS,
  secrets: SUBSPACE_SECRETS,
}) {}
