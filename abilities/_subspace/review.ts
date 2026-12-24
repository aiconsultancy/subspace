import { Schema } from "effect";
export const Sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u));
const text = Schema.NonEmptyString;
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
  verdict: Schema.optionalKey(Schema.Literals(["clear", "blocked", "superseded"])),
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

// Exact target-side AGENTS.md snapshots. A changed policy needs a fresh interpretation.
export function requirements(digest: string, requirePair = false): readonly Requirement[] | null {
  switch (digest) {
    case "19fd48dabb54f2ccb0ee0c3da99894510c9be3b2b401da1a39725fb63afa68b3":
      return requirePair ? ["thermo", ...pair] : ["thermo"];
    case "c318230f46fe5c3ac083f4e8b7c122a4e83c0436830981e25b923ef06d589dd3":
      return pair;
    default:
      return null;
  }
}

export function coverage(
  required: readonly Requirement[],
  scope: { target: string; head: string; mergeBase: string },
  pullRequest: string,
  receipts: readonly Review[],
  complete: boolean,
) {
  const rows = required.map((requirement): Row => {
    const history = receipts.filter((entry) => entry.requirement === requirement);
    const current = (entry: Review) =>
      entry.head === scope.head &&
      entry.target === scope.target &&
      entry.mergeBase === scope.mergeBase;
    const onPull = (entry: Review) =>
      entry.source === pullRequest || entry.source?.startsWith(pullRequest + "#");
    // A later assertion cannot erase an outstanding finding. Keep the
    // blocking receipt and its source until explicitly superseded.
    const blocker = history.findLast(
      (entry) =>
        current(entry) &&
        onPull(entry) &&
        entry.verdict !== "superseded" &&
        (entry.verdict === "blocked" ||
          entry.openFindings?.some((level) => level === "P0" || level === "P1")),
    );
    const latest = blocker ?? history.at(-1);
    const row = (status: Row["status"], reason: string): Row => ({
      requirement,
      status,
      reason,
      source: latest?.source ?? null,
      session: latest?.session ?? null,
    });
    if (!latest) return row("missing", "No review supplied.");
    if (latest.verdict === "superseded")
      return row("superseded", "A replacement review is needed.");
    if (!latest.target || !latest.head || !latest.mergeBase)
      return row("unknown", "Incomplete reviewed range.");
    if (!current(latest)) return row("stale", "The reviewed head, target or merge base differs.");
    if (!onPull(latest)) return row("unknown", "Missing evidence reference on this pull request.");
    if (blocker) return row("blocked", "Blocking verdict or unresolved critical or high finding.");
    if (!latest.independent || !latest.session?.trim())
      return row("unknown", "Independent session not established.");
    if (
      requirement !== "thermo" &&
      (!latest.readOnly || !["high", "xhigh", "max", "ultra"].includes(latest.effort ?? ""))
    )
      return row("unknown", "Read-only review at high effort or higher not established.");
    if (latest.verdict !== "clear" || !latest.openFindings || !latest.decisionsRecorded)
      return row("unknown", "Verdict, findings or recorded resolutions missing.");
    return row("covered", "Current independent review recorded.");
  });
  const sessions = rows
    .filter((row) => row.requirement !== "thermo" && row.status === "covered")
    .map((row) => row.session?.trim());
  const duplicate = new Set(sessions).size !== sessions.length;
  const reviews = rows.map((row): Row =>
    duplicate && row.requirement !== "thermo" && row.status === "covered"
      ? { ...row, status: "unknown", reason: "The two models need distinct sessions." }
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
