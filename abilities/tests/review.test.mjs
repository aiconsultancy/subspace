import { expect, test } from "bun:test";
import {
  coverage,
  requirements,
  qualityDigest as quality,
  pairedDigest,
} from "../check-review-clearance/review.ts";

const source = "https://github.com/example/navigation/pull/42";
const scope = { target: "main", head: "a".repeat(40), mergeBase: "b".repeat(40) };
const marketplace = ["thermo", "thermo-general", "thermo-test-suite"];
const pair = requirements(pairedDigest);
const receipt = (requirement) => ({
  ...scope,
  source,
  requirement,
  session: requirement,
  independent: true,
  readOnly: true,
  effort: "high",
  verdict: "clear",
  openFindings: [],
  decisionsRecorded: true,
});
const [sol, opus] = pair.map(receipt);
const check = (rows, complete = true) => coverage(pair, scope, source, rows, complete);

test("only recognised target policies can be evaluated", () => {
  expect(requirements("unrecognised")).toBeNull();
  expect(requirements(quality)).toEqual(marketplace);
  expect(requirements(quality, true)).toEqual([...marketplace, ...pair]);
});

test("the quality policy is the root AGENTS.md: re-read it before registering a new digest", async () => {
  const policy = await Bun.file(new URL("../../AGENTS.md", import.meta.url)).bytes();
  expect(quality).toBe(new Bun.CryptoHasher("sha256").update(policy).digest("hex"));
});

test("both independent reviews must be complete", () => {
  expect(check([sol, opus]).status).toBe("covered");
  expect(check([sol, opus, { requirement: sol.requirement }]).status).toBe("unknown");
  expect(check([sol, opus], false).status).toBe("unknown");
  expect(check([sol])).toMatchObject({
    status: "unknown",
    reviews: [{ status: "covered" }, { status: "missing" }],
  });
});

test("all three marketplace passes need a clear receipt for the head", () => {
  const status = (receipts) =>
    coverage(requirements(quality), scope, source, receipts, true).status;
  const receipts = marketplace.map(receipt);
  expect(status(receipts)).toBe("covered");
  for (const review of receipts) {
    expect(status(receipts.filter((entry) => entry !== review))).toBe("unknown");
    for (const finding of ["P0", "P1", "P2", "P3"]) {
      const open = { ...review, openFindings: [finding] };
      expect(status([open])).toBe("blocked");
      expect(status([open, ...receipts])).toBe("blocked");
      expect(status([{ ...open, head: "c".repeat(40) }, ...receipts])).toBe("blocked");
      expect(status([{ ...open, superseded: true }, ...receipts])).toBe("covered");
    }
  }
});

test("each part of the reviewed range must match", () => {
  for (const change of [
    { target: "next" },
    { head: "c".repeat(40) },
    { mergeBase: "d".repeat(40) },
  ]) {
    const result = check([sol, { ...opus, ...change }]);
    expect(result.status).toBe("unknown");
    expect(result.reviews[1].status).toBe("stale");
  }
});

test("withdrawn and incomplete reviews cannot clear the pair", () => {
  expect(check([sol, opus, { ...opus, superseded: true }]).reviews[1].status).toBe("superseded");
  for (const change of [
    { source: source + "1" },
    { session: " " + sol.session },
    { session: sol.session },
    { session: " " },
    { independent: false },
    { readOnly: false },
    { effort: "medium" },
    { verdict: undefined },
    { head: undefined },
    { openFindings: undefined },
    { decisionsRecorded: false, openFindings: ["P2"] },
  ])
    expect(check([sol, { ...opus, ...change }]).status).toBe("unknown");
});

test("current blockers win even with missing evidence", () => {
  const hold = { ...sol, verdict: "blocked" };
  expect(check([{ ...hold, source: undefined }, sol, opus]).status).toBe("blocked");
  expect(check([{ ...hold, requirement: "thermo" }, sol, opus]).status).toBe("blocked");
  expect(check([hold, sol, opus]).status).toBe("blocked");
  const prior = { ...hold, source: source + "#issuecomment-1" };
  expect(check([prior, { ...sol, target: "other" }, opus]).reviews[0]).toMatchObject({
    status: "blocked",
    source: prior.source,
  });
  expect(check([{ ...hold, superseded: true }, sol, opus]).status).toBe("covered");
  for (const finding of ["P0", "P1"])
    expect(check([{ ...sol, openFindings: [finding] }], false).status).toBe("blocked");
  expect(check([sol, opus, { ...sol, verdict: "blocked" }]).status).toBe("blocked");
  expect(check([{ ...sol, openFindings: ["P2", "P3"] }, opus]).status).toBe("covered");
});

test("a revision change does not resolve an earlier blocker", () => {
  for (const change of [
    { target: "next" },
    { head: "c".repeat(40) },
    { mergeBase: "d".repeat(40) },
  ]) {
    const old = { ...sol, ...change, openFindings: ["P1"] };
    expect(check([sol, opus, { ...sol, ...change }]).status).toBe("covered");
    expect(check([old, sol, opus]).status).toBe("blocked");
    expect(check([{ ...old, superseded: true }, sol, opus]).status).toBe("covered");
  }
});
