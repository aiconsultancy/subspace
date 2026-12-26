import { Schema } from "effect";
import { Gap } from "./schemas.ts";

// Operators in different time zones must agree on each window boundary.
export const Instant = Schema.String.check(
  Schema.isPattern(
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/u,
  ),
  Schema.makeFilter(
    (s) =>
      Number.isFinite(Date.parse(s)) &&
      new Date(s.slice(0, 10)).toISOString().slice(0, 10) === s.slice(0, 10),
    { expected: "an ISO timestamp with a valid date and explicit UTC offset" },
  ),
);

// Accept the server's timestamp precision, including microseconds.
export const Timestamp = Schema.String.check(
  Schema.makeFilter((s) => Number.isFinite(Date.parse(s)) && /(?:Z|[+-]\d\d:\d\d)$/iu.test(s), {
    expected: "a timestamp with an explicit UTC offset",
  }),
);
export const ReportGap = Schema.Union([
  Gap,
  Schema.Struct({ path: Schema.String, reason: Schema.Literals(["issueChanged", "scopeLimit"]) }),
]);
