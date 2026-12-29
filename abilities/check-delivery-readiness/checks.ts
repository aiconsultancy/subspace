import { Schema } from "effect";
import { block, type Blocker } from "./contract.ts";
import { createHash } from "node:crypto";
import { Card } from "../_subspace/schemas.ts";
import {
  Runs,
  Status,
  checksAt,
  forPull,
  githubRead,
  renderedCards,
  referencesIssue,
} from "../_subspace/github.ts";

const validCard = Schema.is(Card);
export const Pull = Schema.Struct({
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
// Bind the entire decoded readiness input, including rendered cards and PR metadata.
// Only a digest crosses the ability boundary so the PR body stays out of the report.
export const pullDigest = (pr: typeof Pull.Type) =>
  createHash("sha256").update(JSON.stringify(pr)).digest("hex");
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
    /^(AGENTS\.md$|abilities\/|abilities\.json$|agent-skills\/bin\/|subspace-api\/|\.github\/workflows\/suco-abilities\.yml$)/u,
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
  const blockers: Blocker[] = [];
  const builtIn = new Set(["iOS gate", "lockfiles", "private terms"]);
  if (!files || pr.changed_files !== files.length)
    blockers.push(block("Verify the complete changed file list and its required checks."));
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
      block(
        "Confirm a maintainer read is recorded for the current agent instructions or automation changes.",
      ),
    );
  if (
    !runs ||
    runs.total_count !== runs.check_runs.length ||
    !status ||
    status.sha !== head ||
    status.total_count !== status.statuses.length
  )
    blockers.push(block("Verify all GitHub checks and commit statuses for this head."));
  const checks = new Set([...builtIn, ...required]);
  for (const run of runs?.check_runs ?? []) {
    const linked = run.pull_requests.some((pr) => pr.number === pullRequest);
    if (!forPull(run, pullRequest)) continue;
    if (builtIn.has(run.name) && (!linked || run.app.slug !== "github-actions")) continue;
    if (run.head_sha !== head) blockers.push(block("Refresh stale check " + run.name + "."));
    else if (run.status === "completed" && run.conclusion === "success") checks.delete(run.name);
    else if (run.conclusion !== "skipped" || run.status !== "completed") {
      checks.delete(run.name);
      blockers.push(block("Resolve " + run.name + " (" + (run.conclusion ?? run.status) + ")."));
    }
  }
  for (const item of status?.statuses ?? [])
    if (item.state !== "success")
      blockers.push(block("Resolve " + item.context + " (" + item.state + ")."));
  for (const name of checks)
    blockers.push(block("Obtain a passing " + name + " result on this head."));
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
        blockers.push(block("Pin each PR card to this head."));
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
export const targetRef = (get: ReturnType<typeof githubRead>["get"], target: string) =>
  get(
    "git/ref/heads/" + target.split("/").map(encodeURIComponent).join("/"),
    Schema.Struct({ object: Schema.Struct({ sha: Schema.String }) }),
  );
export async function inspect(input: Inspection, signal: AbortSignal) {
  const { repository, pullRequest: number, revision, issue } = input;
  const { head, target, targetCommit } = revision;
  const { get, raw } = githubRead(repository, signal);
  const path = "pulls/" + number;
  const url = "https://github.com/" + repository + "/pull/" + number;
  const blockers: Blocker[] = [];
  const [pr, [runs, status], files] = await Promise.all([
    get(path, Pull, "full"),
    checksAt(get, head),
    get(path + "/files?per_page=100", Files),
  ]);
  if (
    !pr ||
    pr.head.sha !== head ||
    pr.html_url !== url ||
    pr.state !== "open" ||
    pr.base.ref !== target
  )
    return {
      pullDigest: null,
      blockers: [block("Recheck the canonical open PR and current head.")],
    };
  if (pr.draft || pr.mergeable !== true)
    blockers.push(block("Mark the PR ready and verify it can merge cleanly."));
  if (!referencesIssue(pr, issue))
    blockers.push(block("Reference the issue in the PR title or body."));
  blockers.push(...checkBlockers(input, pr, files, runs, status));
  blockers.push(...(await cardBlockers(input, pr, raw)));
  // GitHub can retain an older base SHA on the PR. Compare the live target ref.
  const last = await get(path, Pull, "full");
  const ref = await targetRef(get, target);
  const digest = pullDigest(pr);
  if (!last || ref?.object.sha !== targetCommit || pullDigest(last) !== digest) {
    blockers.push(block("The PR or its target changed or could not be rechecked. Retry."));
    return { pullDigest: null, blockers };
  }
  return { pullDigest: digest, blockers };
}
