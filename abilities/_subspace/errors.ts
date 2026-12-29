import { Schema } from "effect";

/** There is no way to sign in to Subspace on this computer. */
export class SubspaceNotConnected extends Schema.TaggedError<SubspaceNotConnected>()(
  "SubspaceNotConnected",
  { reason: Schema.String },
) {}

/**
 * Subspace refused the request: 401 or 403 if the user may not do it, 404 if there
 * is no such record, and 409 if another person changed it first.
 */
export class SubspaceRefused extends Schema.TaggedError<SubspaceRefused>()("SubspaceRefused", {
  status: Schema.Int,
  reason: Schema.String,
}) {}

/** Subspace gave no answer, or not one that Suco knows. */
export class SubspaceUnavailable extends Schema.TaggedError<SubspaceUnavailable>()(
  "SubspaceUnavailable",
  { reason: Schema.String },
) {}

export class SubspaceAgentRequired extends Schema.TaggedError<SubspaceAgentRequired>()(
  "SubspaceAgentRequired",
  { reason: Schema.String },
) {}
