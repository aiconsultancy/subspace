import { Effect, Schema } from "effect";
import type { Member } from "./identity";
import { problem } from "./problems";
import { DateOnly, Line } from "./validation";

const sourceText = (limit: number) =>
  Line(limit).check(Schema.isPattern(/^[^\u0085\u2028\u2029]+$/u));
const sourceUrl = sourceText(2048).check(
  Schema.makeFilter(
    (value) => {
      if (!/^https?:\/\/[^/\\\s]+/iu.test(value) || /[\\\s]/u.test(value)) return false;
      const url = URL.parse(value);
      return url !== null && !url.username && !url.password;
    },
    { expected: "an absolute HTTP or HTTPS address without credentials" },
  ),
);
const instant = Schema.String.check(
  Schema.isPattern(
    /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,7})?(?:Z|[+-]\d{2}:\d{2})$/u,
  ),
  Schema.makeFilter(
    (value) => {
      if (!Schema.is(DateOnly)(value.slice(0, 10))) return false;
      const date = new Date(value);
      return date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999;
    },
    {
      expected: "a valid date and time with a UTC offset",
    },
  ),
);
const source = {
  userId: Schema.optionalKey(Schema.Never),
  sourceSystem: sourceText(64),
  originalUrl: Schema.optionalKey(Schema.NullOr(sourceUrl)),
  originalCreatedAt: Schema.optionalKey(Schema.NullOr(instant)),
};
export const IssueProvenance = Schema.Struct({
  ...source,
  originalIdentifier: sourceText(200),
  originalCreatorName: Schema.optionalKey(Schema.NullOr(sourceText(200))),
  originalStartedAt: Schema.optionalKey(Schema.NullOr(instant)),
  originalCompletedAt: Schema.optionalKey(Schema.NullOr(instant)),
  originalCanceledAt: Schema.optionalKey(Schema.NullOr(instant)),
}).annotate({ identifier: "IssueProvenance" });
export type IssueProvenance = typeof IssueProvenance.Type;

export const CommentProvenance = Schema.Struct({
  ...source,
  originalAuthorDisplayName: Schema.optionalKey(Schema.NullOr(sourceText(200))),
}).annotate({ identifier: "CommentProvenance" });
export type CommentProvenance = typeof CommentProvenance.Type;

/** Source names are display text only. Never resolve a person or fetch the source URL. */
export function importSource<P extends IssueProvenance | CommentProvenance>(
  member: Member,
  isImport: boolean | undefined,
  provenance: P | undefined,
) {
  return Effect.gen(function* () {
    if (!isImport && !provenance) return null;
    if (member.agentRank || member.service)
      return yield* Effect.fail(problem(403, "Only people may import issues and comments."));
    if (!isImport || !provenance)
      return yield* Effect.fail(problem(400, "Supply both isImport: true and provenance."));
    if (
      provenance.originalCreatedAt &&
      Date.parse(provenance.originalCreatedAt) > Date.now() + 300_000
    )
      return yield* Effect.fail(problem(400, "The original creation time is in the future."));
    const result = { ...provenance };
    const dates: Partial<Record<keyof IssueProvenance, string | null>> = result;
    for (const key of [
      "originalCreatedAt",
      "originalStartedAt",
      "originalCompletedAt",
      "originalCanceledAt",
    ] as const) {
      if (dates[key]) dates[key] = new Date(dates[key]).toISOString();
    }
    return result;
  });
}
