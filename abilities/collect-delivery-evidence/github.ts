import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Schema } from "effect";
import { type Input, fail } from "./contract.ts";
const run = promisify(execFile);
const pull = Schema.fromJsonString(
  Schema.Struct({
    html_url: Schema.String,
    title: Schema.String,
    body: Schema.NullOr(Schema.String),
    body_html: Schema.NullOr(Schema.String),
    head: Schema.Struct({ sha: Schema.String }),
  }),
);
type Delivery = Exclude<Input["request"], { mode: "prepare" }>;

export function github(request: Delivery, signal: AbortSignal) {
  const [, owner, repo, , number] = new URL(request.pullRequest).pathname.split("/");
  if (!number || !repo) fail("Invalid repository.");
  const api = async (path: string) =>
    (
      await run(
        "gh",
        [
          "api",
          "--hostname",
          "github.com",
          "--method",
          "GET",
          "-H",
          path.startsWith("pulls/")
            ? "Accept: application/vnd.github.full+json"
            : "Accept: application/vnd.github.raw+json",
          "repos/" + owner + "/" + repo + "/" + path,
        ],
        { encoding: "buffer", signal, timeout: 20000, maxBuffer: 11 * 1024 * 1024 },
      )
    ).stdout;
  const verify = async () => {
    const pr = Schema.decodeUnknownSync(pull)((await api("pulls/" + number)).toString());
    if (pr.html_url !== request.pullRequest || pr.head.sha !== request.head)
      fail("Use the canonical PR URL and current head, then preview again.");
    const body = pr.body ?? "";
    if (
      !new RegExp("(^|[^A-Z0-9_-])" + request.issue + "(?![A-Z0-9_-])", "iu").test(
        pr.title + " " + body,
      )
    )
      fail("The PR must reference the issue.");
    const prefix = `https://github.com/${owner}/${repo}/blob/${request.head}/`;
    const urls = request.cards.map((path) => prefix + path + "?raw=true");
    const embedded = new Set<string>();
    const html = new HTMLRewriter().on("img", {
      element(img) {
        const url = img.getAttribute("data-canonical-src") ?? img.getAttribute("src");
        if (url && /\/docs\/changes\/[^/]+\/evidence\//u.test(url)) embedded.add(url);
      },
    });
    await html.transform(new Response(pr.body_html ?? "")).text();
    if (embedded.size !== urls.length || urls.some((url) => !embedded.has(url)))
      fail("Embed exactly the listed fixture cards in the PR at their pinned URLs.");
    return urls;
  };
  return { verify, card: (path: string) => api("contents/" + path + "?ref=" + request.head) };
}
