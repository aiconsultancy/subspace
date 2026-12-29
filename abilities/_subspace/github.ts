import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Option, Schema } from "effect";
const run = promisify(execFile);

export function githubRead(repository: string, signal: AbortSignal) {
  const read = async (path: string, format?: "raw" | "full") =>
    (
      await run(
        "gh",
        [
          "api",
          "--hostname",
          "github.com",
          "--method",
          "GET",
          ...(format ? ["-H", "Accept: application/vnd.github." + format + "+json"] : []),
          "repos/" + repository + "/" + path,
        ],
        { encoding: "buffer", signal, timeout: 20000, maxBuffer: 11 * 1024 * 1024 },
      )
    ).stdout;
  return {
    raw: (path: string) => read(path, "raw"),
    get: async <A, I>(path: string, schema: Schema.Codec<A, I>, format?: "full") => {
      const bytes = await read(path, format).catch(() => null);
      return (
        bytes &&
        Option.getOrNull(
          Schema.decodeUnknownOption(Schema.fromJsonString(schema))(bytes.toString()),
        )
      );
    },
  };
}

export function referencesIssue(pr: { title: string; body: string | null }, issue: string) {
  return new RegExp("(^|[^A-Z0-9_-])" + issue + "(?![A-Z0-9_-])", "iu").test(
    pr.title + " " + (pr.body ?? ""),
  );
}
export async function renderedCards(body: string | null) {
  const embedded = new Set<string>();
  const html = new HTMLRewriter().on("img", {
    element(img) {
      const url = img.getAttribute("data-canonical-src") ?? img.getAttribute("src");
      if (url && /\/docs\/changes\/[^/]+\/evidence\//u.test(url)) embedded.add(url);
    },
  });
  await html.transform(new Response(body ?? "")).text();
  return embedded;
}

export const Runs = Schema.Struct({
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
export const Status = Schema.Struct({
  sha: Schema.String,
  total_count: Schema.Int,
  statuses: Schema.Array(Schema.Struct({ context: Schema.String, state: Schema.String })),
});

export function checksAt(get: ReturnType<typeof githubRead>["get"], head: string) {
  return Promise.all([
    get("commits/" + head + "/check-runs?filter=latest&per_page=100", Runs),
    get("commits/" + head + "/status?per_page=100", Status),
  ]);
}
export const forPull = (run: (typeof Runs.Type)["check_runs"][number], number: number) =>
  !run.pull_requests.length || run.pull_requests.some((pr) => pr.number === number);
