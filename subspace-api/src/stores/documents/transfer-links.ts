import { Effect } from "effect";
import { marked } from "marked";
import { posix } from "node:path";
import type { DocumentSource } from "../../core-documents/transfer";
import { isUuid } from "../../validation";
import type { DocumentHome } from "./contract";
import type { TransferReads } from "./transfer-queries";

type Destination = { start: number; end: number; key: string };
const route = "/documents/";

/** Patch only parsed Markdown destinations. Keep formatting, code, image tags, titles and fragments. */
function destinations(content: string, resolve: (href: string) => string | undefined) {
  const links: Destination[] = [];
  let cursor = 0;
  marked.walkTokens(marked.lexer(content), (token) => {
    if (
      token.type !== "link" &&
      token.type !== "def" &&
      token.type !== "image" &&
      token.type !== "escape" &&
      token.type !== "code" &&
      token.type !== "codespan" &&
      token.type !== "html"
    )
      return;
    const offset = content.indexOf(token.raw, cursor);
    if (offset < 0) return;
    cursor = offset + token.raw.length;
    if (token.type !== "link" && token.type !== "def") return;
    const { href, raw } = token;
    const path = href.split(/[?#]/u, 1)[0]!;
    if (!path) return;
    const key = resolve(path);
    if (!key) return;
    const open = raw.indexOf(token.type === "link" ? "](" : "]:");
    if (open < 0) return;
    const start = open + 2 + /^\s*<?/u.exec(raw.slice(open + 2))![0].length;
    if (raw.startsWith(href, start))
      links.push({ start: offset + start, end: offset + start + path.length, key });
  });
  return links;
}

function apply(content: string, links: Destination[], targets: Map<string, string>) {
  let result = "";
  let cursor = 0;
  for (const { start, end, key } of links) {
    const target = targets.get(key);
    if (!target) continue;
    result += content.slice(cursor, start) + target;
    cursor = end;
  }
  return result + content.slice(cursor);
}

function relativeTarget(from: string, href: string) {
  if (/^(?:\/|[a-z][a-z0-9+.-]*:)/iu.test(href)) return;
  try {
    const path = posix.join(posix.dirname(from), decodeURIComponent(href));
    if (path.length <= 320 && !path.includes("\0") && !path.startsWith("../")) return path;
  } catch {
    // A malformed URL remains verbatim.
  }
  return undefined;
}

export function importLinks(
  reads: TransferReads,
  home: DocumentHome,
  { source, content }: { source: DocumentSource; content: string },
  batch: ReadonlyMap<string, string>,
) {
  return Effect.gen(function* () {
    const links = destinations(content, (href) => relativeTarget(source.path, href));
    const paths = [...new Set(links.map((link) => link.key).filter((path) => !batch.has(path)))];
    const targets = new Map([...batch].map(([path, id]) => [path, route + id]));
    for (let i = 0; i < paths.length; i += 500) {
      const rows = yield* reads.sourceLinks(home, source.system, {
        paths: paths.slice(i, i + 500),
      });
      for (const { id, path } of rows) targets.set(path, route + id);
    }
    return apply(content, links, targets);
  });
}

export function exportLinks(
  reads: TransferReads,
  home: DocumentHome,
  source: DocumentSource,
  content: string,
) {
  return Effect.gen(function* () {
    const links = destinations(content, (href) => {
      const id = href.slice(route.length);
      return href.startsWith(route) && isUuid(id) ? id.toLowerCase() : undefined;
    });
    const ids = [...new Set(links.map((link) => link.key))];
    const targets = new Map<string, string>();
    for (let i = 0; i < ids.length; i += 500) {
      const rows = yield* reads.sourceLinks(home, source.system, { ids: ids.slice(i, i + 500) });
      for (const { id, path } of rows) {
        const relative = posix.relative(posix.dirname(source.path), path);
        targets.set(
          id,
          relative
            .split("/")
            .map(encodeURIComponent)
            .join("/")
            .replaceAll("(", "%28")
            .replaceAll(")", "%29"),
        );
      }
    }
    return apply(content, links, targets);
  });
}
