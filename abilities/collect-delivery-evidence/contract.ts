import { Schema } from "effect";
import { Ability } from "suco";
import {
  WRITE_ERRORS,
  SUBSPACE_SECRETS,
  SubspaceAgent,
  SubspaceText,
} from "../_subspace/schemas.ts";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const client = Schema.Literals(["web", "desktop", "ios"]);
const delivery = {
  issue: Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9]*-[1-9][0-9]*$/u)),
  pullRequest: Schema.String.check(
    Schema.isPattern(
      /^https:\/\/github\.com\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+\/pull\/[1-9][0-9]*$/u,
    ),
  ),
  head: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u)),
  title: Schema.NonEmptyString,
  checks: SubspaceText.check(Schema.isMaxLength(10000)),
  agent: SubspaceAgent,
  cards: Schema.Array(
    Schema.String.check(
      Schema.isPattern(
        /^docs\/changes\/[a-zA-Z0-9_-]+\/evidence\/[a-zA-Z0-9_.-]+\.(?:png|jpe?g|gif|webp)$/iu,
      ),
    ),
  ).check(Schema.isMaxLength(12)),
};
export const Preview = Schema.Struct({
  issue: Schema.String,
  pullRequest: Schema.String,
  head: Schema.String,
  title: Schema.String,
  note: Schema.String,
  cards: Schema.Array(
    Schema.Struct({ url: Schema.String, sha256: digest, width: Schema.Int, height: Schema.Int }),
  ),
  previous: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      version: Schema.Int,
      mediaRevision: Schema.Int,
      commitSha: Schema.NullOr(Schema.String),
      media: Schema.Array(Schema.Struct({ sha256: Schema.String })),
    }),
  ),
});
export class EvidenceError extends Schema.TaggedError<EvidenceError>()("EvidenceError", {
  reason: Schema.String,
}) {}
export class CollectDeliveryEvidence extends Ability("collect-delivery-evidence", {
  description:
    "Prepare fixture-only capture instructions, preview a GitHub PR's pinned cards or checks, then update one Subspace evidence entry. Only publish after explicit approval of the preview and visual inspection of all fixture cards. Requires the current Subspace evidence helper and guarded PR evidence API.",
  effect: "writes",
  input: {
    request: Schema.Union([
      Schema.Struct({ mode: Schema.Literal("prepare"), clients: Schema.Array(client) }),
      Schema.Struct({ mode: Schema.Literal("preview"), ...delivery }),
      Schema.Struct({
        mode: Schema.Literal("publish"),
        ...delivery,
        approvedPreview: digest,
        fixturesVerified: Schema.Literal(true),
      }),
    ]),
  },
  output: {
    status: Schema.Literals(["ready", "missingTools", "preview", "published"]),
    message: Schema.String,
    preview: Schema.optionalKey(Preview),
    digest: Schema.optionalKey(digest),
  },
  errors: [EvidenceError, ...WRITE_ERRORS],
  secrets: SUBSPACE_SECRETS,
}) {}
export const fail = (reason: string): never => {
  throw EvidenceError.make({ reason });
};
export type Input = typeof CollectDeliveryEvidence.contract.input.Type;
