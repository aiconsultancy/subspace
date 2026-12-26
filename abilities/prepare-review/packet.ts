import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Option, Schema } from "effect";
import { githubRead, referencesIssue } from "../_subspace/github.ts";
import { Sha } from "../_subspace/schemas.ts";
import { ChangedFile, type PrepareReview, type Thread } from "./contract.ts";

const Pull = Schema.Struct({
  html_url: Schema.String,
  state: Schema.String,
  merged: Schema.Boolean,
  title: Schema.String,
  body: Schema.NullOr(Schema.String),
  head: Schema.Struct({ sha: Sha }),
  base: Schema.Struct({ ref: Schema.String }),
  changed_files: Schema.Int,
});
const Runs = Schema.Struct({
  total_count: Schema.Int,
  check_runs: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      status: Schema.String,
      conclusion: Schema.NullOr(Schema.String),
      head_sha: Sha,
    }),
  ),
});
const Status = Schema.Struct({
  sha: Sha,
  total_count: Schema.Int,
  statuses: Schema.Array(Schema.Struct({ context: Schema.String, state: Schema.String })),
});
const Threads = Schema.Struct({
  headRefOid: Sha,
  baseRefName: Schema.String,
  reviewThreads: Schema.Struct({
    pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
    nodes: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        path: Schema.String,
        isResolved: Schema.Boolean,
        isOutdated: Schema.Boolean,
        comments: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ url: Schema.String })) }),
      }),
    ),
  }),
});
const Response = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Struct({ repository: Schema.Struct({ pullRequest: Threads }) }),
    errors: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  }),
);

// REST review comments omit thread resolution. Query only the metadata needed to link open threads.
const query = `query($owner:String!,$repo:String!,$number:Int!) {
  repository(owner:$owner,name:$repo) {
    pullRequest(number:$number) {
      headRefOid baseRefName
      reviewThreads(first:100) {
        pageInfo { hasNextPage }
        nodes { id path isResolved isOutdated comments(first:1) { nodes { url } } }
      }
    }
  }
}`;
async function threads(repository: string, number: number, signal: AbortSignal) {
  const [owner, repo] = repository.split("/");
  const result = await promisify(execFile)(
    "gh",
    [
      "api",
      "--hostname",
      "github.com",
      "graphql",
      "-f",
      "query=" + query,
      "-f",
      "owner=" + owner,
      "-f",
      "repo=" + repo,
      "-F",
      "number=" + number,
    ],
    { signal, timeout: 20_000, maxBuffer: 2 * 1024 * 1024 },
  ).catch(() => null);
  const response = result && Option.getOrNull(Schema.decodeUnknownOption(Response)(result.stdout));
  return response && !response.errors?.length ? response.data.repository.pullRequest : null;
}

type Input = typeof PrepareReview.contract.input.Type;
type Review = (typeof PrepareReview.contract.output.Type)["review"];

export async function inspect(
  { issue, review: input }: Input,
  review: Review,
  signal: AbortSignal,
) {
  const { repository, pullRequest } = input;
  const { get } = githubRead(repository, signal);
  const path = "pulls/" + pullRequest;
  const url = review.pullRequest;
  const sources: string[] = [];
  const gaps: { path: string; reason: string }[] = [];
  const missing = (reason: string, path = url) => gaps.push({ path, reason });
  if (review.status !== "covered") missing("reviewCoverage");
  const revision = review.revision;
  const pr = await get(path, Pull);
  const empty = { files: [], checks: [], unresolvedThreads: [], sources, gaps, merged: null };
  if (!pr || pr.html_url !== url) {
    missing("unavailablePullRequest");
    return empty;
  }
  sources.push(url);
  if (!referencesIssue(pr, issue)) missing("missingIssueReference");
  if (!revision || pr.state !== "open" || pr.merged) {
    missing("unverifiedOpenRevision");
    return { ...empty, merged: pr.merged };
  }
  const { head, target, targetCommit } = revision;
  if (pr.head.sha !== head || pr.base.ref !== target) {
    missing("revisionChanged");
    return empty;
  }
  const [files, runs, status, discussion] = await Promise.all([
    get(path + "/files?per_page=100", Schema.Array(ChangedFile)),
    get("commits/" + head + "/check-runs?filter=latest&per_page=100", Runs),
    get("commits/" + head + "/status?per_page=100", Status),
    threads(repository, pullRequest, signal),
  ]);
  const [last, targetRef] = await Promise.all([
    get(path, Pull),
    get(
      "git/ref/heads/" + target.split("/").map(encodeURIComponent).join("/"),
      Schema.Struct({ object: Schema.Struct({ sha: Sha }) }),
    ),
  ]);
  if (targetRef?.object.sha !== targetCommit || JSON.stringify(last) !== JSON.stringify(pr)) {
    missing("revisionChanged");
    return empty;
  }
  const checksUrl = url + "/checks";
  if (files) sources.push(url + "/files");
  if (!files || files.length !== pr.changed_files) missing("incompleteFiles", url + "/files");
  const checks: { name: string; status: string }[] = [];
  if (runs || status) sources.push(checksUrl);
  if (
    !runs ||
    runs.total_count !== runs.check_runs.length ||
    runs.check_runs.some((r) => r.head_sha !== head)
  )
    missing("incompleteChecks", checksUrl);
  for (const run of runs?.check_runs ?? [])
    if (run.head_sha === head)
      checks.push({ name: run.name, status: run.conclusion ?? run.status });
  if (!status || status.total_count !== status.statuses.length || status.sha !== head)
    missing("incompleteStatuses", checksUrl);
  if (status?.sha === head)
    for (const item of status.statuses) checks.push({ name: item.context, status: item.state });
  const unresolvedThreads: (typeof Thread.Type)[] = [];
  if (!discussion || discussion.headRefOid !== head || discussion.baseRefName !== target)
    missing("unverifiedThreads");
  else {
    if (discussion.reviewThreads.pageInfo.hasNextPage) missing("moreThreads");
    for (const t of discussion.reviewThreads.nodes) {
      if (t.isResolved) continue;
      const link = t.comments.nodes[0]?.url ?? url;
      unresolvedThreads.push({ id: t.id, path: t.path, isOutdated: t.isOutdated, url: link });
      missing("unresolvedThread", link);
    }
  }
  return { files: files ?? [], checks, unresolvedThreads, sources, gaps, merged: pr.merged };
}
