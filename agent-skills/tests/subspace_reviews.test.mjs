import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { reviewLines } from "../bin/subspace_reviews.mjs";

test("names ready-made reviews and saves the project's own words to files", t => {
  const folder = mkdtempSync(join(tmpdir(), "subspace-reviews-test-"));
  t.after(() => rmSync(folder, { recursive: true }));
  const lines = reviewLines([
    { name: "defect-review", models: ["opus", "sol"], instructions: null },
    { name: "Plain English: words!", models: ["provider/model"], instructions: "Flag jargon.\nSay what to do." },
    { name: "日本語", models: ["opus"], instructions: "Check it." },
  ], () => folder);
  assert.deepEqual(lines, ["defect-review:opus", "defect-review:sol",
    `${folder}/2-plain-english-words.md:provider/model`, `${folder}/3-review.md:opus`]);
  assert.equal(readFileSync(join(folder, "2-plain-english-words.md"), "utf8"),
    "# Plain English: words!\n\nFlag jargon.\nSay what to do.\n");
});

test("refuses a ready-made name that could be a file on this computer", () => {
  for (const name of [".env", "../notes", "/etc/hosts", "a b"]) {
    assert.throws(() => reviewLines([{ name, models: ["opus"], instructions: null }]), /not the name of a ready-made review/);
  }
});

test("refuses a model that could be an option of a command", () => {
  assert.throws(() => reviewLines([{ name: "defect-review", models: ["--agent=build/x"], instructions: null }]),
    /not a model that can review/);
});

test("makes no folder when every review is ready-made", () => {
  assert.deepEqual(reviewLines([{ name: "defect-review", models: ["opus"], instructions: null }],
    () => assert.fail("no folder is needed")), ["defect-review:opus"]);
});
