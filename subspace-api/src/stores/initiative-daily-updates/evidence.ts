import { Effect, Schema } from "effect";
import { problem } from "../../problems";
import type { Evidence } from "./contract";
import { evidenceLimit } from "./policy";

const occurredAt = Schema.Union([Schema.Date, Schema.String, Schema.Number]);
const work = Schema.Array(
  Schema.Struct({
    reference: Schema.String,
    title: Schema.String,
    state: Schema.String,
    occurredAt,
  }),
);
const pulls = Schema.Array(
  Schema.Struct({
    repository: Schema.String,
    number: Schema.Number,
    title: Schema.NullOr(Schema.String),
    state: Schema.NullOr(Schema.String),
    occurredAt,
  }),
);

export function decodeEvidence(issues: unknown, decisions: unknown, pullRequests: unknown) {
  return Effect.gen(function* () {
    const issueRows = yield* Schema.decodeUnknownEffect(work)(issues);
    const decisionRows = yield* Schema.decodeUnknownEffect(work)(decisions);
    const pullRows = yield* Schema.decodeUnknownEffect(pulls)(pullRequests);
    const evidence: Evidence[] = [
      ...issueRows.map((row) => ({
        ...row,
        kind: "issue" as const,
        occurredAt: new Date(row.occurredAt).toISOString(),
      })),
      ...decisionRows.map((row) => ({
        ...row,
        kind: "decision" as const,
        occurredAt: new Date(row.occurredAt).toISOString(),
      })),
      ...pullRows.map((row) => ({
        kind: "pullRequest" as const,
        reference: `https://github.com/${row.repository}/pull/${row.number}`,
        title: row.title ?? "Pull request activity",
        state: row.state ?? "observed",
        occurredAt: new Date(row.occurredAt).toISOString(),
      })),
    ];
    return evidence
      .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
      .slice(0, evidenceLimit);
  }).pipe(Effect.mapError(() => problem(500, "The activity evidence could not be read.")));
}
