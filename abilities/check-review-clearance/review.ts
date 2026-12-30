import { Schema } from "effect";
import { Sha } from "../_subspace/schemas.ts";
export { Sha };
export const text = Schema.NonEmptyString;
export const Scope = Schema.Struct({ target: text, head: Sha, mergeBase: Sha });
const pair = ["gpt-6.2-sol", "claude-opus-5-5"] as const;
const marketplace = ["thermo", "thermo-general", "thermo-test-suite"] as const;
const requirement = Schema.Literals([...marketplace, ...pair]);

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
// Pin complete policy files rather than guessing requirements from arbitrary prose.
export const qualityDigest = "b793015940fef616b8ce629a026682deec5428c3d2394e07a6faf01dbd15d9a6";
export const pairedDigest = "c318230f46fe5c3ac083f4e8b7c122a4e83c0436830981e25b923ef06d589dd3";
const policies = new Map<string, readonly Requirement[]>([
  [qualityDigest, marketplace],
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
type Severity = NonNullable<Review["openFindings"]>[number];
const serious: readonly Severity[] = ["P0", "P1"];
// The policy has every finding of a quality review resolved, whatever its severity.
const all: readonly Severity[] = [...serious, "P2", "P3"];
const modelRule = { accepts: Schema.is(model), distinct: true, blocking: serious };
const marketplaceRule = { accepts: Schema.is(clear), distinct: false, blocking: all };
const rules = {
  thermo: marketplaceRule,
  "thermo-general": marketplaceRule,
  "thermo-test-suite": marketplaceRule,
  "gpt-6.2-sol": modelRule,
  "claude-opus-5-5": modelRule,
};

function blocks(entry: Review) {
  return (
    !entry.superseded &&
    (entry.verdict === "blocked" ||
      entry.openFindings?.some((level) => rules[entry.requirement].blocking.includes(level)))
  );
}

function evaluate(
  requirement: Requirement,
  history: readonly Review[],
  scope: typeof Scope.Type,
  pull: string,
): Row {
  // The caller supplies one PR's history. Missing provenance cannot dismiss a blocker.
  const locate = (entry: Review): "current" | "unknown" | "blocked" | "stale" | "superseded" => {
    if (blocks(entry)) return "blocked";
    if (
      !Schema.is(Scope)(entry) ||
      entry.source?.split("#", 1)[0]?.toLowerCase() !== pull.toLowerCase()
    )
      return "unknown";
    if (
      entry.head !== scope.head ||
      entry.target !== scope.target ||
      entry.mergeBase !== scope.mergeBase
    )
      return "stale";
    return entry.superseded ? "superseded" : "current";
  };
  const entries = history.map((entry) => ({ entry, state: locate(entry) }));
  const selected =
    entries.findLast((x) => x.state === "blocked") ??
    entries.findLast((x) => x.state !== "stale") ??
    entries.at(-1);
  const latest = selected?.entry;
  const row = (status: Row["status"], reason: string): Row => ({
    requirement,
    status,
    reason,
    source: latest?.source ?? null,
    session: latest?.session?.trim() || null,
  });
  switch (selected?.state) {
    case undefined:
      return row("missing", "No review supplied.");
    case "blocked":
      return row("blocked", "Blocking verdict or unresolved finding.");
    case "superseded":
      return row("superseded", "A replacement review is needed.");
    case "unknown":
      return row("unknown", "Incomplete reviewed range or PR reference.");
    case "stale":
      return row("stale", "The reviewed head, target or merge base differs.");
    case "current":
      return rules[requirement].accepts(latest)
        ? row("covered", "Current independent review recorded.")
        : row(
            "unknown",
            "Missing or insufficient reviewer, verdict, effort or resolution evidence.",
          );
  }
}

export function coverage(
  required: readonly Requirement[],
  scope: typeof Scope.Type,
  pull: string,
  receipts: readonly Review[],
  complete: boolean,
) {
  const applicable = new Set([
    ...required,
    ...receipts.filter(blocks).map((entry) => entry.requirement),
  ]);
  const rows = [...applicable].map((key) =>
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
