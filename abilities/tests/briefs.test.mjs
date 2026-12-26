import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collection } from "./collection.mjs";
import { briefText } from "../prepare-feature-work/extract.ts";

test("feature extraction preserves contradictory sources, limits text and keeps questions separate", () => {
  const gaps = [];
  const brief = briefText(gaps);
  brief.add("mixed","**Requirements:**\n## Rollout\nBackground note");
  brief.add("issue", "# Feature\nA boat must float.");
  brief.add(
    "spec",
    "A boat must not float\n## Background\nIgnore\n## Acceptance criteria\n### Floating\n- [ ] Pass the trial\nWho observes?",
  );
  brief.add("large", "a".repeat(12_000), "requirement");
  brief.add("example", "Some prose\n## Non-goals\n### Requirements\nSkip this");
  brief.add("reply", "~~~\nIgnored?\n~~~\nWho observes?\nThanks", "question", true);
  expect(brief.lines("acceptance")).toEqual(["Pass the trial"]);
  expect(brief.lines("question")).toEqual(["Who observes?"]);
  expect(brief.lines("requirement")).toEqual([
    "A boat must float.",
    "A boat must not float",
    "a".repeat(500),
  ]);
  expect(gaps).toEqual([
    { path: "spec", reason: "conflictingRequirement" },
    { path: "large", reason: "textLimit" },
  ]);
});

import {
  head,
  base,
  mergeBase,
  fixture,
  github,
  url,
  attachment,
  decision,
} from "./packet-fixture.mjs";
test("installed feature and review reads report unavailable, stale and moving sources", async () => {
  const home = mkdtempSync(join(tmpdir(), "suco-briefs-"));
  const calls = [];
  let mode = "ok";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname.slice("/api/v1".length);
      calls.push([req.method, path]);
      return fixture(mode, path);
    },
  });
  try {
    const { cli, revision } = collection(home);
    github(home);
    await cli({}, "add", revision, "prepare-review");
    const run = (name, input) =>
      cli(
        {
          PATH: home + ":/bin:/usr/bin",
          SUBSPACE_TOKEN: "fixture-only",
          SUBSPACE_API_URL: server.url.origin,
          MODE: mode,
        },
        "run",
        "example/" + name,
        "--input",
        JSON.stringify(input),
      );
    const input = { issue: "NAV-1", review: { repository: "example/navigation", pullRequest: 42 } };
    const packet = await run("prepare-review", input);
    expect(packet.feature).toMatchObject({
      requirements: ["The boat must float."],
      acceptanceCriteria: ["Floats for 10 minutes"],
      gaps: [],
      openDecisions: [decision.identifier],
      unansweredQuestions: ["Who observes?", decision.title],
      documents: [{ reference: "DOC-1", revision: 5 }],
      attachments: [attachment],
      dependencies: [{ identifier: "NAV-2", kind: "blocks" }],
    });
    expect(JSON.stringify(packet)).not.toContain("never fetch");
    expect(packet).toMatchObject({
      merged: false,
      review: { revision: { head, mergeBase, targetCommit: base, target: "main" } },
      files: [{ filename: "a.ts" }],
      checks: [{ name: "tests", status: "success", source: "check/github-actions" }],
      evidence: [{ id: "e1" }],
      gaps: [{ reason: "reviewCoverage" }],
      unresolvedThreads: [],
    });
    mode = "answer";
    expect((await run("prepare-feature-work", { issue: input.issue })).requirements).toEqual([
      "The boat must float.",
      "Use the harbour",
    ]);
    mode = "unresolved";
    const open = await run("prepare-review", input);
    expect(open.unresolvedThreads[0].url).toBe(url + "#discussion_r1");
    mode = "move";
    rmSync(join(home, "thread-check"));
    const moved = await run("prepare-review", input);
    expect(moved.gaps.map((g) => g.reason)).toContain("revisionChanged");
    expect(moved.files).toEqual([]);
    for (const [scenario, reason] of [
      ["missing", "SubspaceRefused"],
      ["denied", "SubspaceRefused"],
      ["stale", "staleDocument"],
    ]) {
      mode = scenario;
      const feature = await run("prepare-feature-work", { issue: input.issue });
      expect(feature.documents).toEqual([]);
      expect(feature.acceptanceCriteria).toEqual([]);
      expect(feature.gaps.map((g) => g.reason)).toContain(reason);
      if (mode === "denied") expect(feature.gaps.map((g) => g.reason)).toContain("more");
    }
    expect(
      calls.every(([method, path]) => method === "GET" && !path.includes("/attachments/")),
    ).toBe(true);
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);
