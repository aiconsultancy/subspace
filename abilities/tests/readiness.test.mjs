import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collection, source } from "./collection.mjs";
test("installed readiness combines pinned GETs, issue requirements, evidence and reviews", async () => {
  const home = mkdtempSync(join(tmpdir(), "suco-ready-"));
  const head = "a".repeat(40),
    base = "b".repeat(40),
    mergeBase = "c".repeat(40);
  const url = "https://github.com/example/navigation/pull/42";
  const input = {
    issue: "NAV-1",
    localChecksPassedAt: head,
    review: {
      repository: "example/navigation",
      pullRequest: 42,
      complete: true,
      receipts: ["thermo", "thermo-general", "thermo-test-suite"].map((requirement) => ({
        source: url,
        head,
        target: "main",
        mergeBase,
        requirement,
        session: requirement,
        independent: true,
        verdict: "clear",
        openFindings: [],
        decisionsRecorded: true,
      })),
    },
  };
  let denied = false;
  const methods = [];
  const issue = {
    identifier: "NAV-1",
    type: "issue",
    archivedAt: null,
    blocked: false,
    humanApproval: null,
    state: { type: "started" },
    todoCounts: { done: 0, total: 0 },
  };
  const entry = {
    id: "e1",
    title: "Tests",
    version: 2,
    mediaRevision: 0,
    pullRequestUrl: url,
    commitSha: head,
    note: "Checks passed.",
    media: [],
  };
  const reviews = { kind: "general", subject: url, revision: head, allMet: true };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      methods.push(req.method);
      const { pathname, searchParams } = new URL(req.url);
      if (denied) return Response.json({}, { status: 403 });
      if (pathname === "/api/v1/issues/NAV-1") return Response.json(issue);
      if (
        pathname === "/api/v1/issues/NAV-1/review-status" &&
        searchParams.get("subject") === url &&
        searchParams.get("revision") === head &&
        searchParams.get("kind") === "general"
      )
        return Response.json(reviews);
      if (pathname === "/api/v1/issues/NAV-1/evidence")
        return Response.json({ items: [entry], nextCursor: null });
      return new Response(null, { status: 404 });
    },
  });
  try {
    const { cli, revision } = collection(home);
    await cli({}, "add", revision, "check-delivery-readiness");
    const json = (name, data) => writeFileSync(join(home, name), JSON.stringify(data));
    const pr = {
      html_url: url,
      title: "NAV-1 Work",
      body: null,
      body_html: null,
      head: { sha: head },
      base: { ref: "main", sha: mergeBase },
      state: "open",
      mergeable: true,
      draft: false,
      changed_files: 1,
    };
    json("pr", pr);
    json("moved", { ...pr, head: { sha: mergeBase } });
    const checks = ["iOS gate", "lockfiles", "private terms", "collection"].map((name) => ({
      name,
      head_sha: head,
      pull_requests: [{ number: 42 }],
      app: { slug: "github-actions" },
      status: "completed",
      conclusion: "success",
    }));
    json("checks", { total_count: checks.length, check_runs: checks });
    json("policy", {
      type: "file",
      encoding: "base64",
      content: readFileSync(join(source, "../AGENTS.md")).toString("base64"),
    });
    writeFileSync(
      join(home, "gh"),
      `#!/bin/sh
set -eu
test "$1 $2 $3 $4 $5" = "api --hostname github.com --method GET"
echo "$*" >>"$HOME/calls"
for last in "$@"; do :; done
case "$last" in
 repos/example/navigation/pulls/42)
 if [ "$MODE" = move ] && [ -f "$HOME/checked" ]; then cat "$HOME/moved"; else cat "$HOME/pr"; fi
 if [ "$6" = -H ]; then touch "$HOME/checked"; fi;;
 repos/example/navigation/contents/docs/changes/nav/evidence/nav.png?ref=${head}) printf fixture;;
 repos/example/navigation/git/ref/heads/main) if [ "$MODE" = target ] && [ -f "$HOME/checked" ]; then echo '{"object":{"sha":"${head}"}}'; else echo '{"object":{"sha":"${base}"}}'; fi;;
 repos/example/navigation/compare/${base}...${head}?per_page=1) echo '{"merge_base_commit":{"sha":"${mergeBase}"}}';;
 repos/example/navigation/contents/AGENTS.md?ref=${base}) cat "$HOME/policy";;
 repos/example/navigation/commits/${head}/check-runs*) cat "$HOME/checks";;
 repos/example/navigation/commits/${head}/status*) echo '{"sha":"${head}","total_count":0,"statuses":[]}';;
 repos/example/navigation/pulls/42/files*) if [ "$MODE" = installer ]; then echo '[{"filename":"subspace-installer/README.md","previous_filename":"integrations/opencode-fleet-pairing/test.ts"}]'; elif [ "$MODE" = policy ]; then echo '[{"filename":".github/actions/setup/action.yml"}]'; elif [ "$MODE" = rules ]; then echo '[{"filename":"AGENTS.md"}]'; else echo '[{"filename":"abilities.json"}]'; fi;;
 *) exit 1;;
esac
`,
      { mode: 0o700 },
    );
    const run = (mode = "normal", body = input) =>
      cli(
        {
          PATH: home + ":/bin:/usr/bin",
          SUBSPACE_TOKEN: "fixture-only",
          SUBSPACE_API_URL: server.url.origin,
          MODE: mode,
        },
        "run",
        "example/check-delivery-readiness",
        "--input",
        JSON.stringify(body),
      );
    expect(await run()).toMatchObject({ ready: true, blockers: [], evidenceId: "e1" });
    json("pr", { ...pr, title: "Other work", draft: true, changed_files: 2 });
    const incomplete = (await run()).blockers.join(" ");
    for (const text of ["Reference the issue", "ready", "complete changed file list"])
      expect(incomplete).toContain(text);
    json("pr", pr);
    const installer = (await run("installer")).blockers.join(" ");
    expect(installer).toContain("Installer host capability tests");
    expect(installer).toContain("passing build");
    checks[2].pull_requests = [{ number: 43 }];
    json("checks", { total_count: checks.length, check_runs: checks });
    expect((await run()).blockers.join(" ")).toContain("private terms");
    checks[2].pull_requests = [{ number: 42 }];
    json("checks", { total_count: checks.length, check_runs: checks });
    expect((await run("policy")).blockers.join(" ")).toContain("maintainer");
    const read = { ...input, maintainerReadAt: head };
    expect((await run("policy", read)).ready).toBe(true);
    json("checks", { total_count: 3, check_runs: checks.slice(0, 3) });
    expect((await run("policy", read)).ready).toBe(true);
    expect((await run("rules", read)).blockers.join(" ")).toContain("passing collection");
    json("checks", { total_count: checks.length, check_runs: checks });
    expect(
      (await run("normal", { ...input, review: { ...input.review, receipts: [] } })).ready,
    ).toBe(false);
    rmSync(join(home, "checked"));
    expect((await run("move")).blockers.join(" ")).toContain("changed");
    rmSync(join(home, "checked"));
    expect((await run("target")).blockers.join(" ")).toContain("changed");
    const card =
      url.split("/pull/")[0] + "/blob/" + head + "/docs/changes/nav/evidence/nav.png?raw=true";
    json("pr", { ...pr, body_html: '<img src="' + card + '">' });
    expect((await run()).blockers.join(" ")).toContain("screenshots");
    entry.media = [{ sha256: createHash("sha256").update("fixture").digest("hex") }];
    expect((await run()).ready).toBe(true);
    entry.media[0].sha256 = head;
    expect((await run()).blockers.join(" ")).toContain("Refresh evidence");
    json("pr", pr);
    entry.media = [];
    denied = true;
    expect((await run()).ready).toBe(false);
    denied = false;
    issue.blocked = true;
    issue.todoCounts.total = 1;
    issue.humanApproval = { allMet: false };
    reviews.allMet = false;
    entry.commitSha = base;
    checks.pop();
    checks[0].conclusion = "cancelled";
    json("checks", { total_count: checks.length, check_runs: checks });
    const blocked = await run("normal", { ...input, localChecksPassedAt: base });
    expect(blocked.ready).toBe(false);
    expect(blocked.findings.filter((f) => f.repair).map((f) => f.repair)).toEqual([
      "todos",
      "evidence",
    ]);
    expect(blocked).toMatchObject({ evidence: { id: "e1", version: 2, mediaRevision: 0 } });
    for (const reason of [
      "blocking",
      "to-dos",
      "human",
      "general",
      "stale evidence",
      "collection",
      "cancelled",
      "local",
    ])
      expect(blocked.blockers.join(" ")).toContain(reason);
    expect(methods.every((method) => method === "GET")).toBe(true);
    expect(
      readFileSync(join(home, "calls"), "utf8")
        .trim()
        .split("\n")
        .every((c) => c.startsWith("api --hostname github.com --method GET ")),
    ).toBe(true);
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);
