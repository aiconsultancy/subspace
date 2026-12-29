import { Effect } from "effect";
import { parser, Table } from "@lezer/markdown";
import { posix } from "node:path";
import type { DocumentSource } from "../../core-documents/transfer";
import { isUuid } from "../../validation";
import type { DocumentHome } from "./contract";
import type { TransferReads } from "./transfer-queries";

type Destination = { start: number; end: number; key: string };
const route = "/documents/";
const markdown = parser.configure(Table);

function insideQuote(content: string, end: number) {
  return content.slice(content.lastIndexOf("\n", end - 1) + 1, end).replace(/^.*> ?/u, "");
}

/** Patch only parsed Markdown destinations. Keep formatting, code, image tags, titles and fragments. */
function destinations(content: string, resolve: (href: string) => string | undefined) {
  const links: (Destination & { label?: string })[] = [];
  const images = new Set<string>();
  const labelKey = (label: string) => label.trim().replace(/\s+/gu, " ").toLowerCase();
  // Token text can recur verbatim in fenced examples and nested blockquotes.
  // Work in source offsets throughout so only the URL of a live link changes.
  markdown.parse(content).iterate({
    enter({ name, node, from, to }): false | void {
      // The web renderer ends a table before an indented code example.
      // Lezer includes it as a row, with the indentation outside the node.
      if (name === "TableRow") {
        const block = node.parent?.parent;
        const mark = block?.name === "ListItem" ? block.getChild("ListMark") : null;
        // A quote can have a different prefix on each line. Measure the list
        // marker and the row independently, inside their respective quotes.
        let indent = insideQuote(content, from);
        if (mark) {
          const marker = insideQuote(content, mark.to);
          const gap = /^[ \t]+/u.exec(content.slice(mark.to, mark.to + 4));
          indent = indent.slice(marker.length + (gap?.[0].length ?? 1));
        }
        if (/^(?: {4}| {0,3}\t)/u.test(indent)) return false;
      }
      if (name === "Image" && !node.getChild("URL")) {
        const label = node.getChild("LinkLabel");
        const alt = content.slice(from + 2, to).split("]")[0]!;
        images.add(
          labelKey(
            label && label.to - label.from > 2 ? content.slice(label.from + 1, label.to - 1) : alt,
          ),
        );
      }
      if (name !== "URL") return;
      const owner = node.parent;
      if (owner?.name !== "Link" && owner?.name !== "LinkReference") return;
      const start = content[from] === "<" ? from + 1 : from;
      const path = content.slice(start, start === from ? to : to - 1).split(/[?#]/u, 1)[0]!;
      if (!path) return;
      const key = resolve(path);
      if (!key) return;
      const label = owner.name === "LinkReference" && owner.getChild("LinkLabel");
      links.push({
        start,
        end: start + path.length,
        key,
        label: label ? labelKey(content.slice(label.from + 1, label.to - 1)) : undefined,
      });
    },
  });
  // An image can share a definition with a regular link. Preserve its destination.
  return links.filter(({ label }) => !label || !images.has(label));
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
