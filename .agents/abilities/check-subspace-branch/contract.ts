import { Schema } from "effect";
import { Ability } from "suco";

const Sha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/u));
export const Revision = Schema.Struct({ base: Sha, head: Sha });

export class BranchUnavailable extends Schema.TaggedError<BranchUnavailable>()(
  "BranchUnavailable",
  { operation: Schema.String },
) {}

export class CheckSubspaceBranch extends Ability("check-subspace-branch", {
  description:
    "Preview the committed diff from the merge base with origin/main. Supply the previewed base and head in approval to run the checkout's pre-push hooks. Only passed means the hooks succeeded. Does not push or merge.",
  effect: "writes",
  input: { approval: Schema.optionalKey(Revision) },
  output: {
    ...Revision.fields,
    status: Schema.Literals(["preview", "empty", "dirty", "stale", "passed", "failed"]),
    files: Schema.Array(Schema.String),
    command: Schema.Array(Schema.String),
  },
  errors: [BranchUnavailable],
}) {}
