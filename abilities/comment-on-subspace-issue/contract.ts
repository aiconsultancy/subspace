import { Schema } from "effect";
import { Ability } from "suco";
import {
  SUBSPACE_ERRORS,
  SUBSPACE_SECRETS,
  SubspaceAgent,
  SubspaceReference,
  SubspaceText,
} from "../_subspace/schemas.ts";

export class CommentOnSubspaceIssue extends Ability("comment-on-subspace-issue", {
  description:
    "Add a comment to an issue of Subspace, such as NAV-12. Use it for a question, a problem that stops the work, or a finished result, and not to say that you started or that nothing changed. `body` is Markdown. Set `needsAttention` if a person must act. `agent` is your exact model and version. After `SubspaceUnavailable` the comment can exist, so look with `read-subspace-issue` before you try again.",
  effect: "writes",
  input: {
    issue: SubspaceReference,
    body: SubspaceText,
    needsAttention: Schema.optionalKey(Schema.Boolean),
    agent: Schema.optionalKey(SubspaceAgent),
  },
  output: { id: Schema.String, createdAt: Schema.String },
  errors: SUBSPACE_ERRORS,
  secrets: SUBSPACE_SECRETS,
}) {}
