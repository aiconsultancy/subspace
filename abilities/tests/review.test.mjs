import { expect, test } from "bun:test";
import { coverage, requirements } from "../_subspace/review.ts";

const source = "https://github.com/example/navigation/pull/42";
const scope = { target: "main", head: "a".repeat(40), mergeBase: "b".repeat(40) };
const pair = requirements("c318230f46fe5c3ac083f4e8b7c122a4e83c0436830981e25b923ef06d589dd3");
const quality = "19fd48dabb54f2ccb0ee0c3da99894510c9be3b2b401da1a39725fb63afa68b3";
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
  expect(requirements(quality)).toEqual(["thermo"]);
  expect(requirements(quality, true)).toEqual(["thermo", ...pair]);
  expect(check([sol, opus]).status).toBe("covered");
  expect(check([sol, opus], false).status).toBe("unknown");
  expect(check([sol])).toMatchObject({
    status: "unknown",
    reviews: [{ status: "covered" }, { status: "missing" }],
  });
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
  expect(check([sol, opus, { ...opus, verdict: "superseded" }]).reviews[1].status).toBe(
    "superseded",
  );
  for (const change of [
    { source: source + "1" },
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
  expect(check([hold, sol, opus]).status).toBe("blocked");
  const prior = { ...hold, source: source + "#issuecomment-1" };
  expect(check([prior, { ...sol, target: "other" }, opus]).reviews[0]).toMatchObject({
    status: "blocked",
    source: prior.source,
  });
  expect(check([{ ...hold, verdict: "superseded" }, sol, opus]).status).toBe("covered");
  for (const finding of ["P0", "P1"])
    expect(check([{ ...sol, openFindings: [finding] }], false).status).toBe("blocked");
  expect(check([sol, opus, { ...sol, verdict: "blocked" }]).status).toBe("blocked");
  expect(check([{ ...sol, openFindings: ["P2", "P3"] }, opus]).status).toBe("covered");
});
