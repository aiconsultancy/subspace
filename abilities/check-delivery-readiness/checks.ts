import { Schema } from "effect";
import type { Blocker } from "./contract.ts";
import { createHash } from "node:crypto";
import { Card } from "../_subspace/schemas.ts";
import { githubRead, renderedCards, referencesIssue } from "../_subspace/github.ts";

const validCard = Schema.is(Card);
const Pull = Schema.Struct({
  html_url: Schema.String,
  state: Schema.String,
  draft: Schema.Boolean,
  mergeable: Schema.NullOr(Schema.Boolean),
  title: Schema.String,
  body: Schema.NullOr(Schema.String),
  body_html: Schema.NullOr(Schema.String),
  head: Schema.Struct({ sha: Schema.String }),
  base: Schema.Struct({ ref: Schema.String, sha: Schema.String }),
  changed_files: Schema.Int,
});
const Runs = Schema.Struct({
  total_count: Schema.Int,
  check_runs: Schema.Array(
    Schema.Struct({
      head_sha: Schema.String,
      pull_requests: Schema.Array(Schema.Struct({ number: Schema.Int })),
      app: Schema.Struct({ slug: Schema.String }),
      name: Schema.String,
      status: Schema.String,
      conclusion: Schema.NullOr(Schema.String),
    }),
  ),
});
const Status = Schema.Struct({
  sha: Schema.String,
  total_count: Schema.Int,
  statuses: Schema.Array(Schema.Struct({ context: Schema.String, state: Schema.String })),
});
const Files = Schema.Array(
  Schema.Struct({ filename: Schema.String, previous_filename: Schema.optionalKey(Schema.String) }),
);

type Inspection = {
  repository: string;
  pullRequest: number;
  revision: { head: string; target: string; targetCommit: string };
  issue: string;
  required: readonly string[];
  maintainerRead: boolean;
  media: readonly { sha256: string }[];
};

// Match pull_request paths in the Subspace workflows, including both sides of renames.
const presubmits = [
  [
    "Web app checks",
    /^(subspace-web\/|subspace-api\/openapi\.json$|\.github\/workflows\/web\.yml$)/u,
  ],
  [
    "collection",
    /^(abilities\/|abilities\.json$|agent-skills\/bin\/|subspace-api\/|\.github\/workflows\/suco-abilities\.yml$)/u,
  ],
  [
    "Installer host capability tests",
    /^(subspace-installer\/|\.github\/workflows\/installer-host-capabilities\.yml$)/u,
  ],
  [
    "build",
    /^(integrations\/opencode-fleet-pairing\/|subspace-desktop\/(mise\.toml|scripts\/(product|bundle-opencode)\.sh)$|\.github\/workflows\/publish-opencode\.yml$)/u,
  ],
] as const;

function checkBlockers(
  { revision: { head }, required, maintainerRead, pullRequest }: Inspection,
  pr: typeof Pull.Type,
  files: typeof Files.Type | null,
  runs: typeof Runs.Type | null,
  status: typeof Status.Type | null,
) {
  const blockers: string[] = [];
  const builtIn = new Set(["iOS gate", "lockfiles", "private terms"]);
  if (!files || pr.changed_files !== files.length)
    blockers.push("Verify the complete changed file list and its required checks.");
  let needsRead = false;
  for (const file of files ?? []) {
    for (const name of [file.filename, file.previous_filename ?? ""]) {
      if (
        /(^|\/)(AGENTS\.md|SKILL\.md|Makefile|prek\.toml|mise\.toml|\.pre-commit-config\.yaml|scripts\/(check-push\.py|review-pr\.sh)|\.github\/(workflows|actions)\/.*|\.githooks\/.*)$/u.test(
          name,
        )
      )
        needsRead = true;
      for (const [check, paths] of presubmits) if (paths.test(name)) builtIn.add(check);
    }
  }
  if (needsRead && !maintainerRead)
    blockers.push(
      "Confirm a maintainer read is recorded for the current agent instructions or automation changes.",
    );
  if (
    !runs ||
    runs.total_count !== runs.check_runs.length ||
    !status ||
    status.sha !== head ||
    status.total_count !== status.statuses.length
  )
    blockers.push("Verify all GitHub checks and commit statuses for this head.");
  const checks = new Set([...builtIn, ...required]);
  for (const run of runs?.check_runs ?? []) {
    const linked = run.pull_requests.some((pr) => pr.number === pullRequest);
    if (run.pull_requests.length && !linked) continue;
    if (builtIn.has(run.name) && (!linked || run.app.slug !== "github-actions")) continue;
    if (run.head_sha !== head) blockers.push("Refresh stale check " + run.name + ".");
    else if (run.status === "completed" && run.conclusion === "success") checks.delete(run.name);
    else if (run.conclusion !== "skipped" || run.status !== "completed") {
      checks.delete(run.name);
      blockers.push("Resolve " + run.name + " (" + (run.conclusion ?? run.status) + ").");
    }
  }
  for (const item of status?.statuses ?? [])
    if (item.state !== "success")
      blockers.push("Resolve " + item.context + " (" + item.state + ").");
  for (const name of checks) blockers.push("Obtain a passing " + name + " result on this head.");
  return blockers;
}
async function cardBlockers(
  { repository, revision: { head }, media }: Inspection,
  pr: typeof Pull.Type,
  raw: ReturnType<typeof githubRead>["raw"],
) {
  const blockers: Blocker[] = [];
  const prefix = "https://github.com/" + repository + "/blob/" + head + "/";
  const cards = await renderedCards(pr.body_html);
  const hashes = new Set(media.map((image) => image.sha256));
  if (cards.size !== media.length || cards.size > 12)
    blockers.push({
      repair: "evidence",
      message: "Match the PR cards to the evidence screenshots.",
    });
  else
    for (const link of cards) {
      const card = link.slice(prefix.length, -"?raw=true".length);
      if (!link.startsWith(prefix) || !link.endsWith("?raw=true") || !validCard(card)) {
        blockers.push("Pin each PR card to this head.");
        continue;
      }
      const bytes = await raw("contents/" + card + "?ref=" + head).catch(() => null);
      if (!bytes || !hashes.delete(createHash("sha256").update(bytes).digest("hex")))
        blockers.push({
          repair: bytes ? "evidence" : null,
          message: "Refresh evidence for " + card + ".",
        });
    }
  return blockers;
}
export async function inspect(input: Inspection, signal: AbortSignal) {
  const { repository, pullRequest: number, revision, issue } = input;
  const { head, target, targetCommit } = revision;
  const { get, raw } = githubRead(repository, signal);
  const path = "pulls/" + number;
  const url = "https://github.com/" + repository + "/pull/" + number;
  const blockers: string[] = [];
  const [pr, runs, status, files] = await Promise.all([
    get(path, Pull, "full"),
    get("commits/" + head + "/check-runs?filter=latest&per_page=100", Runs),
    get("commits/" + head + "/status?per_page=100", Status),
    get(path + "/files?per_page=100", Files),
  ]);
  if (
    !pr ||
    pr.head.sha !== head ||
    pr.html_url !== url ||
    pr.state !== "open" ||
    pr.base.ref !== target
  )
    return ["Recheck the canonical open PR and current head."];
  if (pr.draft || pr.mergeable !== true)
    blockers.push("Mark the PR ready and verify it can merge cleanly.");
  if (!referencesIssue(pr, issue)) blockers.push("Reference the issue in the PR title or body.");
  blockers.push(...checkBlockers(input, pr, files, runs, status));
  const cards = await cardBlockers(input, pr, raw);
  // GitHub can retain an older base SHA on the PR. Compare the live target ref.
  const last = await get(path, Pull, "full");
  const ref = await get(
    "git/ref/heads/" + target.split("/").map(encodeURIComponent).join("/"),
    Schema.Struct({ object: Schema.Struct({ sha: Schema.String }) }),
  );
  if (!last || ref?.object.sha !== targetCommit || JSON.stringify(last) !== JSON.stringify(pr))
    blockers.push("The PR or its target changed or could not be rechecked. Retry.");
  return [...blockers, ...cards];
}
