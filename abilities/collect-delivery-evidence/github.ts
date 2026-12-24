import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Schema } from "effect";
import { type CollectDeliveryEvidence, EvidenceError } from "./contract.ts";
const run = promisify(execFile);
const pull = Schema.fromJsonString(
  Schema.Struct({
    html_url: Schema.String,
    title: Schema.String,
    body: Schema.NullOr(Schema.String),
    head: Schema.Struct({ sha: Schema.String }),
  }),
);
export const fail = (reason: string): never => {
  throw EvidenceError.make({ reason });
};
export type Input = typeof CollectDeliveryEvidence.contract.input.Type;
type Delivery = Exclude<Input["request"], { mode: "prepare" }>;

export function github(request: Delivery, signal: AbortSignal) {
  const [, , , owner, repo, , number] = request.pullRequest.split("/");
  if (repo === "." || repo === "..") fail("Invalid repository.");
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
          "Accept: application/vnd.github.raw+json",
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
    const embedded = new Set(
      [...body.matchAll(/!\[[^\]\n]*\]\(([^)\s]+)\)/gu)]
        .map((match) => match[1])
        .filter((url) => url.includes("/docs/changes/") && url.includes("/evidence/")),
    );
    if (embedded.size !== urls.length || urls.some((url) => !embedded.has(url)))
      fail("Embed exactly the listed fixture cards in the PR at their pinned URLs.");
    return urls;
  };
  return { verify, card: (path: string) => api("contents/" + path + "?ref=" + request.head) };
}
