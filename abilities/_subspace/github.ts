import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Option, Schema } from "effect";
const run = promisify(execFile);

export const IssueKey = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9]*-[1-9][0-9]*$/u));
export const Card = Schema.String.check(
  Schema.isPattern(
    /^docs\/changes\/[a-zA-Z0-9_-]+\/evidence\/[a-zA-Z0-9_.-]+\.(?:png|jpe?g|gif|webp)$/iu,
  ),
);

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
