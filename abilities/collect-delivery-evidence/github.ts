import { githubRead, renderedCards, referencesIssue } from "../_subspace/github.ts";
import { Schema } from "effect";
import { type Input, fail } from "./contract.ts";
const pull = Schema.Struct({
  html_url: Schema.String,
  title: Schema.String,
  body: Schema.NullOr(Schema.String),
  body_html: Schema.NullOr(Schema.String),
  head: Schema.Struct({ sha: Schema.String }),
});
type Delivery = Exclude<Input["request"], { mode: "prepare" }>;

export function github(request: Delivery, signal: AbortSignal) {
  const [, owner, repo, , number] = new URL(request.pullRequest).pathname.split("/");
  if (!number || !repo) fail("Invalid repository.");
  const { get, raw } = githubRead(owner + "/" + repo, signal);
  const verify = async () => {
    const pr = await get("pulls/" + number, pull, "full");
    if (!pr) return fail("Check GitHub access and the PR response, then preview again.");
    if (pr.html_url !== request.pullRequest || pr.head.sha !== request.head)
      return fail("Use the canonical PR URL and current head, then preview again.");
    if (!referencesIssue(pr, request.issue)) fail("The PR must reference the issue.");
    const prefix = `https://github.com/${owner}/${repo}/blob/${request.head}/`;
    const urls = request.cards.map((path) => prefix + path + "?raw=true");
    const embedded = await renderedCards(pr.body_html);
    if (embedded.size !== urls.length || urls.some((url) => !embedded.has(url)))
      fail("Embed exactly the listed fixture cards in the PR at their pinned URLs.");
    return urls;
  };
  return { verify, card: (path: string) => raw("contents/" + path + "?ref=" + request.head) };
}
