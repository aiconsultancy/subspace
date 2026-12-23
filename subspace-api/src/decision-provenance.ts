import { Effect, Schema } from "effect";
import { answerChannels } from "./decision-constants";
import { problem } from "./problems";
import { answerEvidenceKinds } from "./schema";
import { Line, Paragraph } from "./validation";

/** How an answer reached the decision, as it is saved and returned. */
export const AnswerProvenance = Schema.Struct({
  channel: Schema.Literals(answerChannels).annotate({
    description:
      "decisions: the web app, desktop or REST. slack: the Slack relay. teams: a verified Teams design review. irc: an answer citing an IRC message. mcpApp: subspace_answer_decision, the MCP App view's answer tool, as the host reports it; only hosts that declared MCP Apps are offered that tool, but such a host can let its model call it, so it does not prove the person used the view. mcpAgent: subspace_set_decision_status.",
  }),
  agentModel: Schema.NullOr(Schema.String),
  evidenceKind: Schema.NullOr(Schema.Literals(answerEvidenceKinds)),
  evidenceReference: Schema.NullOr(Schema.String),
  evidenceExcerpt: Schema.NullOr(Schema.String),
}).annotate({
  identifier: "DecisionAnswerProvenance",
  description:
    "How an answer reached the decision: its channel and, for a person's agent, the agent's model and evidence. An mcpApp answer is as the MCP host reported it, not proof that the person used the view. A decision returns null until it is answered.",
});
export type AnswerProvenance = typeof AnswerProvenance.Type;

/*
 * The answer evidence that can quote the person's private comment, its reference and excerpt, is
 * hidden with the comment from a reader who may not read it: REST returns it as null, as it does
 * the comment, and MCP leaves it out, as it does the comment. Audit events, which never hold the
 * comment, leave it out for every reader. The channel, agent model and evidence kind stay.
 */

/** A provenance with the quoting evidence as null, as REST returns it. */
export const withQuotedEvidenceNull = (provenance: AnswerProvenance): AnswerProvenance => ({
  ...provenance,
  evidenceReference: null,
  evidenceExcerpt: null,
});

/** A provenance without the quoting evidence, as MCP and audit events return it. */
export const withoutQuotedEvidence = <T extends object>({
  evidenceReference: _reference,
  evidenceExcerpt: _excerpt,
  ...kept
}: T & { readonly evidenceReference?: unknown; readonly evidenceExcerpt?: unknown }) => kept;

/**
 * An audit event's changes without the quoting evidence, as every audit read returns them, for
 * events recorded before as well as new ones.
 */
export const auditChangesWithoutQuotedEvidence = (changes: Record<string, unknown>) => {
  const provenance = changes.answerProvenance;
  return typeof provenance === "object" && provenance !== null
    ? { ...changes, answerProvenance: withoutQuotedEvidence(provenance) }
    : changes;
};

/** What a person's agent states about itself when it answers for them over MCP. */
export const OnBehalf = Schema.Struct({
  agentModel: Line(100).annotate({
    description: "Your model and version, such as Claude Opus 5.5.",
  }),
  evidenceKind: Schema.optional(Schema.Literals(answerEvidenceKinds)),
  evidenceReference: Schema.optional(Paragraph(2000)).annotate({
    description: "Where the person asked you, such as a session or thread.",
  }),
  evidenceExcerpt: Schema.optional(Paragraph(4000)).annotate({
    description: "The person's words, quoted.",
  }),
});
export type OnBehalf = typeof OnBehalf.Type;

/**
 * The route that delivered an answer, stated by the server code that serves it and never decoded
 * from a client's request body. Only a person's agent adds what it states about itself.
 */
export type AnswerRoute =
  | { readonly channel: "decisions" }
  | { readonly channel: "irc" }
  | { readonly channel: "teams" }
  | { readonly channel: "slack" }
  | { readonly channel: "mcpApp" }
  | { readonly channel: "mcpAgent"; readonly onBehalf?: OnBehalf | undefined };

type Answerer = { readonly agentRank: string | null; readonly agentModel: string | null };

/**
 * The provenance an answer saves for its route. A person's agent states its model; a fleet agent
 * answers as itself, with its registered model, and states nothing on a person's behalf.
 */
export function resolveAnswerProvenance(answerer: Answerer, route: AnswerRoute) {
  const onBehalf = route.channel === "mcpAgent" ? route.onBehalf : undefined;
  if (answerer.agentRank && onBehalf)
    return Effect.fail(
      problem(400, "A fleet agent answers as itself. Leave out on-behalf provenance."),
    );
  if (route.channel === "mcpAgent" && !answerer.agentRank && !onBehalf)
    return Effect.fail(
      problem(400, "Answering for a person, put your model and version in onBehalf.agentModel."),
    );
  const text = (value: string | undefined) => value?.trim() || null;
  return Effect.succeed({
    channel: route.channel,
    agentModel: answerer.agentRank ? answerer.agentModel : text(onBehalf?.agentModel),
    evidenceKind: onBehalf?.evidenceKind ?? null,
    evidenceReference: text(onBehalf?.evidenceReference),
    evidenceExcerpt: text(onBehalf?.evidenceExcerpt),
  } satisfies AnswerProvenance);
}
