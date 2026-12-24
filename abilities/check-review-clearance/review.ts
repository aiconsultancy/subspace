import { Schema } from "effect";
export const Sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u));
export const text = Schema.NonEmptyString;
export const Scope = Schema.Struct({ target: text, head: Sha, mergeBase: Sha });
const requirement = Schema.Literals(["thermo", "gpt-6.2-sol", "claude-opus-5-5"]);

// Absent evidence is a normal result. Do not infer independence from a GitHub login.
export const Receipt = Schema.Struct({
  requirement,
  source: Schema.optionalKey(text),
  session: Schema.optionalKey(text),
  target: Schema.optionalKey(text),
  head: Schema.optionalKey(Sha),
  mergeBase: Schema.optionalKey(Sha),
  independent: Schema.optionalKey(Schema.Boolean),
  readOnly: Schema.optionalKey(Schema.Boolean),
  effort: Schema.optionalKey(text),
  verdict: Schema.optionalKey(Schema.Literals(["clear", "blocked"])),
  superseded: Schema.optionalKey(Schema.Boolean),
  openFindings: Schema.optionalKey(Schema.Array(Schema.Literals(["P0", "P1", "P2", "P3"]))),
  decisionsRecorded: Schema.optionalKey(Schema.Boolean),
});

export const Coverage = Schema.Struct({
  requirement,
  status: Schema.Literals(["covered", "missing", "stale", "superseded", "blocked", "unknown"]),
  reason: text,
  source: Schema.NullOr(text),
  session: Schema.NullOr(text),
});
type Review = typeof Receipt.Type;
type Row = typeof Coverage.Type;
type Requirement = Review["requirement"];
const pair = ["gpt-6.2-sol", "claude-opus-5-5"] as const;
// Pin complete policy files rather than guessing requirements from arbitrary prose.
export const qualityDigest = "19fd48dabb54f2ccb0ee0c3da99894510c9be3b2b401da1a39725fb63afa68b3";
export const pairedDigest = "c318230f46fe5c3ac083f4e8b7c122a4e83c0436830981e25b923ef06d589dd3";
const policies = new Map<string, readonly Requirement[]>([
  [qualityDigest, ["thermo"]],
  [pairedDigest, pair],
]);

export function requirements(digest: string, requirePair = false) {
  const policy = policies.get(digest);
  if (!policy) return null;
  return requirePair ? [...new Set([...policy, ...pair])] : policy;
}

const clear = Schema.Struct({
  independent: Schema.Literal(true),
  session: text.check(Schema.isPattern(/\S/u)),
  verdict: Schema.Literal("clear"),
  openFindings: Schema.Array(Schema.Literals(["P2", "P3"])),
  decisionsRecorded: Schema.Literal(true),
});
const model = Schema.Struct({
  ...clear.fields,
  readOnly: Schema.Literal(true),
  effort: Schema.Literals(["high", "xhigh", "max", "ultra"]),
});
const modelRule = { accepts: Schema.is(model), distinct: true };
const rules = {
  thermo: { accepts: Schema.is(clear), distinct: false },
  "gpt-6.2-sol": modelRule,
  "claude-opus-5-5": modelRule,
};

function evaluate(
  requirement: Requirement,
  history: readonly Review[],
  scope: typeof Scope.Type,
  pull: string,
): Row {
  const onPull = (entry: Review) => entry.source === pull || entry.source?.startsWith(pull + "#");
  // A new revision cannot dispose of an unresolved finding on the same PR.
  const blocker = history.findLast(
    (entry) =>
      !entry.superseded &&
      onPull(entry) &&
      (entry.verdict === "blocked" ||
        entry.openFindings?.some((level) => level === "P0" || level === "P1")),
  );
  const current = (entry: Review) =>
    entry.head === scope.head &&
    entry.target === scope.target &&
    entry.mergeBase === scope.mergeBase;
  // Only ignore a delayed receipt if its range is demonstrably stale.
  const relevant = history.findLast(
    (entry) => !Schema.is(Scope)(entry) || !onPull(entry) || current(entry),
  );
  const latest = blocker ?? relevant ?? history.at(-1);
  const row = (status: Row["status"], reason: string): Row => ({
    requirement,
    status,
    reason,
    source: latest?.source ?? null,
    session: latest?.session?.trim() || null,
  });
  if (blocker) return row("blocked", "Blocking verdict or unresolved critical or high finding.");
  if (!latest) return row("missing", "No review supplied.");
  if (latest.superseded) return row("superseded", "A replacement review is needed.");
  if (!Schema.is(Scope)(latest) || !onPull(latest))
    return row("unknown", "Incomplete reviewed range or PR reference.");
  if (!current(latest)) return row("stale", "The reviewed head, target or merge base differs.");
  return rules[requirement].accepts(latest)
    ? row("covered", "Current independent review recorded.")
    : row("unknown", "Missing or insufficient reviewer, verdict, effort or resolution evidence.");
}

export function coverage(
  required: readonly Requirement[],
  scope: typeof Scope.Type,
  pull: string,
  receipts: readonly Review[],
  complete: boolean,
) {
  const rows = required.map((key) =>
    evaluate(
      key,
      receipts.filter((item) => item.requirement === key),
      scope,
      pull,
    ),
  );
  const distinct = (row: Row) => rules[row.requirement].distinct && row.status === "covered";
  const sessions = rows.filter(distinct).map((row) => row.session);
  const duplicate = new Set(sessions).size !== sessions.length;
  const reviews = rows.map((row): Row =>
    duplicate && distinct(row)
      ? { ...row, status: "unknown", reason: "Independent models require distinct sessions." }
      : row,
  );
  if (reviews.some((row) => row.status === "blocked"))
    return { reviews, status: "blocked" as const, reason: "Resolve blocking reviews." };
  if (!complete || reviews.some((row) => row.status !== "covered"))
    return {
      reviews,
      status: "unknown" as const,
      reason: "Evidence is incomplete or does not cover this revision.",
    };
  return {
    reviews,
    status: "covered" as const,
    reason: "Supplied evidence covers the required reviews only.",
  };
}
