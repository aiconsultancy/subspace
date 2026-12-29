import { isMarkdownFileUrl } from "@/lib/files/file-kind.ts";
import {
  REF_KEY_ATTRIBUTE,
  REF_KIND_ATTRIBUTE,
  REF_REVISION_ATTRIBUTE,
  linkRefs,
} from "@/lib/refs/ref-dom.ts";
import { findRefs } from "@/lib/refs/ref-pattern.ts";

import {
  FILE_IMAGE_SOURCE_ATTRIBUTE,
  FILE_NAME_ATTRIBUTE,
  MARKDOWN_CLASSES,
  sharedMarkdownParser,
} from "./markdown-parser.ts";
import { MENTION_CLASS, MENTION_MEMBER_ATTRIBUTE } from "./mentions.ts";
import { passageSource } from "./passages.ts";
import { sanitiseMarkdownHtml } from "./sanitise.ts";
import { placeTokens, readPositions } from "./source-positions.ts";

import type { MarkdownParserOptions } from "./markdown-parser.ts";
import type { CodeSource, SourcePositions } from "./source-positions.ts";
import type { Ref, RefMatch, RefPattern } from "@/lib/refs/ref-pattern.ts";
import type { Token } from "marked";

/**
 * Renders the API's Markdown to sanitised HTML for the UI to place, and
 * says what is in it: the people mentioned, the keys to resolve, and the
 * managed files it links to or shows.
 *
 * What the UI wires up in the HTML:
 *
 * - keys are `<span data-ref-kind data-ref-key [data-ref-revision]>` with
 *   the key as written. They stay plain text until the UI resolves them:
 *   then it puts a tile in the span's place (or leaves it, if the key does
 *   not resolve). Touching punctuation shares a `ref-group` span with it,
 *   which should not wrap;
 * - a pull request's bare address is a link already, so that link carries
 *   the attributes and stays a link until the pull request resolves;
 * - mentions are `<span class="mention" data-member-id>`;
 * - links to managed files carry `data-file-index`, their place in `files`.
 *   They need the sign-in token, so the UI opens them in the viewer on
 *   click instead of following them;
 * - issue-file images are `<img data-file-src data-file-index>` with no
 *   `src`; the UI fetches the file with the token and sets `src` to an
 *   object URL.
 */

/** A mention in the text. */
export interface MarkdownMention {
  /** The member's id, in lower case. */
  readonly memberId: string;
  /** The label as written, without the `@`. */
  readonly label: string;
}

/** A key in the text, to resolve before showing its tile. */
export type MarkdownReference = Ref;

/** A managed file the text links to or shows. */
export interface MarkdownFile {
  /** The relative content path for the issue or project file. */
  readonly url: string;
  /** A name from the link text or the image's alt text, else the last part of the URL. */
  readonly name: string;
  /** The text shows it as an image. */
  readonly image: boolean;
}

export interface RenderedMarkdown {
  /** Sanitised HTML. */
  readonly html: string;
  /** Original code payloads in document order, independent of the displayed LF offsets. */
  readonly codeCopies?: readonly string[];
  /** The people mentioned, each once, in order. */
  readonly mentions: readonly MarkdownMention[];
  /** The keys, each once, in order. */
  readonly references: readonly MarkdownReference[];
  /** The managed files, each once, in order; `data-file-index` points here. */
  readonly files: readonly MarkdownFile[];
}

export interface RenderMarkdownOptions {
  /** The keys the reader can open; without one, keys stay text. */
  readonly refPattern?: RefPattern | null;
  /** The app's origin; defaults to the page's. */
  readonly origin?: string | null;
  /** Issue-file images inline (the default) or as links to the viewer. */
  readonly fileImages?: MarkdownParserOptions["fileImages"];
}

/** The attribute on issue-file links and images giving their place in `files`. */
export const FILE_INDEX_ATTRIBUTE = "data-file-index";

/** The attributes on a key's span, defined with the other tile attributes. */
export {
  REF_KEY_ATTRIBUTE,
  REF_REVISION_ATTRIBUTE,
} from "@/lib/refs/ref-dom.ts";

const EMPTY: RenderedMarkdown = {
  html: "",
  mentions: [],
  references: [],
  files: [],
};

function pageOrigin(): string | null {
  return typeof location === "undefined" ? null : location.origin;
}

function markRef(element: Element, match: RefMatch) {
  element.setAttribute(REF_KIND_ATTRIBUTE, match.kind);
  element.setAttribute(REF_KEY_ATTRIBUTE, match.key);

  if (match.revision !== null)
    element.setAttribute(REF_REVISION_ATTRIBUTE, String(match.revision));
}

function refSpan(document: Document, match: RefMatch): Element {
  const span = document.createElement("span");

  markRef(span, match);
  span.textContent = match.label;

  return span;
}

/** Marks the links that show a pull request's bare address. */
function markPullRequestLinks(root: ParentNode, pattern: RefPattern | null) {
  for (const link of Array.from(root.querySelectorAll("a[href]"))) {
    const address = link.textContent;
    const [match] = findRefs(address, pattern);

    if (match?.label === address && link.getAttribute("href") === address)
      markRef(link, match);
  }
}

/**
 * A file's name: an image's alt text, as the parser carried it, or a
 * link's text; else the last part of the URL.
 */
function fileName(element: Element, image: boolean, url: string): string {
  const name =
    element.getAttribute(FILE_NAME_ATTRIBUTE) ??
    (image ? "" : element.textContent.trim());

  return name === "" ? url.slice(url.lastIndexOf("/") + 1) : name;
}

/** Numbers the managed files in order and lists each once. */
function collectFiles(root: ParentNode): MarkdownFile[] {
  const files: MarkdownFile[] = [];
  const indexes = new Map<string, number>();

  for (const element of Array.from(
    root.querySelectorAll(`a[href], img[${FILE_IMAGE_SOURCE_ATTRIBUTE}]`),
  )) {
    const shown = element.localName === "img";

    const image =
      shown || element.classList.contains(MARKDOWN_CLASSES.imageLink);

    const url = element.getAttribute(
      shown ? FILE_IMAGE_SOURCE_ATTRIBUTE : "href",
    );

    if (isMarkdownFileUrl(url)) {
      let index = indexes.get(url);

      if (index === undefined) {
        index = files.length;
        indexes.set(url, index);
        files.push({ url, name: fileName(element, image, url), image });
      }

      element.setAttribute(FILE_INDEX_ATTRIBUTE, String(index));
    }

    element.removeAttribute(FILE_NAME_ATTRIBUTE);
  }

  return files;
}

function collectMentions(root: ParentNode): MarkdownMention[] {
  const mentions = new Map<string, MarkdownMention>();

  for (const span of Array.from(
    root.querySelectorAll(`span.${MENTION_CLASS}[${MENTION_MEMBER_ATTRIBUTE}]`),
  )) {
    const memberId = span.getAttribute(MENTION_MEMBER_ATTRIBUTE) ?? "";

    if (!mentions.has(memberId))
      mentions.set(memberId, {
        memberId,
        label: span.textContent.replace(/^@/u, ""),
      });
  }

  return [...mentions.values()];
}

function parserFor(options: RenderMarkdownOptions) {
  return sharedMarkdownParser({
    origin: options.origin === undefined ? pageOrigin() : options.origin,
    fileImages: options.fileImages ?? "inline",
  });
}

/** CR and CRLF endings indexed by their position in the LF-normalised source. */
function originalEndings(source: string): ReadonlyMap<number, string> {
  const endings = new Map<number, string>();
  let removed = 0;

  for (const { 0: ending, index } of source.matchAll(/\r\n?/gu)) {
    endings.set(index - removed, ending);
    removed += ending.length - 1;
  }

  return endings;
}

/** Recover tabs the list lexer expanded, keeping any partial tab at the indent as spaces. */
function restoreLeadingTabs(line: string, written: string): string {
  if (!written.includes("\t")) return line;

  const spaces = /^ +/u.exec(line)?.[0] ?? "";
  const suffix = line.slice(spaces.length);

  if (spaces === "" || suffix.startsWith("\t") || !written.endsWith(suffix))
    return line;

  const prefix = written.slice(0, written.length - suffix.length);
  const [, indent] = /(?:^|> ?)([ \t]*)$/u.exec(prefix) ?? [];

  if (indent === undefined || !indent.includes("\t")) return line;

  const columns = [0];
  let column = 0;

  for (const char of indent) {
    column += char === "\t" ? 4 - (column % 4) : 1;
    columns.push(column);
  }

  const start = column - spaces.length;

  if (start < 0) return line;

  const first = columns.findIndex((place) => place >= start);

  return `${" ".repeat((columns[first] ?? start) - start)}${indent.slice(first)}${suffix}`;
}

/** Code text with the line endings of its original source lines. */
function codeCopies(
  parser: ReturnType<typeof parserFor>,
  tokens: Token[],
  source: string,
  normal: string,
  placedSources?: ReadonlyMap<Token, CodeSource>,
) {
  const copies: string[] = [];
  const endings = originalEndings(source);
  let codeSources = placedSources;

  void parser.walkTokens(tokens, (token) => {
    if (token.type !== "code" || typeof token.text !== "string") return;

    const { raw } = token;
    const text = token.text;

    const fenced = token.codeBlockStyle !== "indented";
    codeSources ??= placeTokens(tokens, normal, {
      includeText: false,
    }).codeSources;
    const written = codeSources.get(token);

    if (written === undefined) {
      const terminated =
        raw.endsWith("\n") ||
        (fenced && raw.split("\n").length > text.split("\n").length + 1);

      copies.push(
        text !== "" && terminated && !text.endsWith("\n") ? `${text}\n` : text,
      );

      return;
    }

    // Container markers are removed by the lexer, but each code line still occupies a physical line.
    const lines = text.split("\n");

    if (lines.at(-1) === "") lines.pop();

    let start = fenced
      ? normal.indexOf("\n", written.start) + 1
      : written.start;

    let payload = "";

    for (const line of lines) {
      const end = normal.indexOf("\n", start);
      const physicalLine = normal.slice(start, end === -1 ? undefined : end);

      payload += restoreLeadingTabs(line, physicalLine);

      if (end !== -1) payload += endings.get(end) ?? "\n";

      start = end === -1 ? normal.length : end + 1;
    }

    // An unclosed fence can end with an empty quoted line whose ending was removed.
    const finalEnd = normal.indexOf("\n", start);

    if (
      fenced &&
      raw.endsWith("\n") &&
      finalEnd !== -1 &&
      finalEnd === written.lineEnd
    )
      payload += endings.get(finalEnd) ?? "\n";

    copies.push(payload);
  });

  return copies;
}

/** Marks the keys and files in sanitised HTML and says what it holds. */
function finishMarkdown(
  fragment: DocumentFragment,
  { refPattern: pattern = null }: RenderMarkdownOptions,
): RenderedMarkdown {
  const document = fragment.ownerDocument;
  const references = new Map<string, MarkdownReference>();

  markPullRequestLinks(fragment, pattern);
  linkRefs(
    fragment,
    pattern,
    (match) => {
      const { label: _label, index: _index, ...reference } = match;

      references.set(`${reference.key} ${reference.revision ?? ""}`, reference);

      return refSpan(document, match);
    },
    (element) => element.classList.contains(MENTION_CLASS),
  );

  const files = collectFiles(fragment);
  const mentions = collectMentions(fragment);
  const container = document.createElement("div");

  container.append(fragment);

  return {
    html: container.innerHTML,
    mentions,
    references: [...references.values()],
    files,
  };
}

/** Renders Markdown from the API to sanitised HTML and what it holds. Needs a DOM. */
export function renderMarkdown(
  source: string | null | undefined,
  options: RenderMarkdownOptions = {},
): RenderedMarkdown {
  if (source === null || source === undefined || source.trim() === "")
    return EMPTY;

  const parser = parserFor(options);
  const text = passageSource(source);
  const tokens = parser.lexer(text);
  const html = parser.parser(tokens);

  return {
    ...finishMarkdown(sanitiseMarkdownHtml(html), options),
    codeCopies: codeCopies(parser, tokens, source, text),
  };
}

export interface PlacedMarkdown extends RenderedMarkdown {
  readonly positions: SourcePositions;
}

/** Renders as `renderMarkdown` does, and says where the text stands in the source. */
export function renderPlacedMarkdown(
  source: string,
  options: RenderMarkdownOptions = {},
): PlacedMarkdown {
  const parser = parserFor(options);
  const text = passageSource(source);
  const tokens = parser.lexer(text);
  const placed = placeTokens(tokens, text);
  const fragment = sanitiseMarkdownHtml(parser.parser(placed.tokens));
  const positions = readPositions(fragment, placed, text);

  return {
    ...finishMarkdown(fragment, options),
    positions,
    codeCopies: codeCopies(parser, tokens, source, text, placed.codeSources),
  };
}
