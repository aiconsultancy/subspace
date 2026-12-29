import { Marked } from "marked";

import { isIssueFileUrl, isMarkdownFileUrl } from "@/lib/files/file-kind.ts";

import { imageLabel } from "./image-label.ts";
import { mentionExtension } from "./mentions.ts";
import { escapeHtml, isExternalHref, safeHref } from "./safe-href.ts";
import { leafExtension } from "./source-positions.ts";

import type { RendererObject, Tokens } from "marked";

/**
 * Marked, set up for the API's GitHub-flavoured Markdown:
 *
 * - raw HTML in the source shows as text and is never rendered;
 * - headings move down two levels (`#` is `h3`), as the page's own title
 *   and section headings sit above them; `h6` is the lowest;
 * - links keep only targets `safeHref` allows; other sites open in a new
 *   tab without an opener or referrer; a refused link shows its text only;
 * - images never load from their URL. An image of an issue file becomes an
 *   `<img>` with no `src` and the file's URL in `data-file-src`, for the UI
 *   to fetch with the sign-in token, or, with `fileImages: "link"`, a link;
 *   any other image becomes a link reading `[Image: alt]`;
 * - task list boxes are marks with "Done" and "Not done" labels, not
 *   controls;
 * - `@[Label](member:<id>)` mentions show as `@Label`.
 */

/** How the rendered HTML marks what the UI styles or wires up. */
export const MARKDOWN_CLASSES = {
  blockedLink: "markdown-blocked-link",
  fileImage: "markdown-file-image",
  imageLink: "markdown-image-link",
  task: "markdown-task",
  taskDone: "markdown-task-done",
} as const;

/** The attribute holding an issue-file image's URL, which the UI loads with the sign-in token. */
export const FILE_IMAGE_SOURCE_ATTRIBUTE = "data-file-src";

/**
 * The attribute carrying an issue-file image's alt text, as its file name,
 * from the parser to `renderMarkdown`, which reads and removes it.
 */
export const FILE_NAME_ATTRIBUTE = "data-file-name";

export interface MarkdownParserOptions {
  /** The app's origin; web links elsewhere open in a new tab. `null` treats every web link as elsewhere. */
  readonly origin: string | null;
  /** Show issue-file images inline (`inline`, the default) or as links that open the viewer (`link`). */
  readonly fileImages: "inline" | "link";
}

/** The lowest heading level HTML has. */
const LOWEST_HEADING = 6;

/** How far Markdown headings move down. */
const HEADING_OFFSET = 2;

/** Managed attachment references stored in issue and document Markdown. */
const MANAGED_MEDIA =
  /^(subspace|nett)-media:([0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})$/u;

function fileTarget(
  href: string,
  area: "media" | "attachments",
): string | null {
  const [, scheme, id] = MANAGED_MEDIA.exec(href.trim()) ?? [];

  if (id === undefined) return safeHref(href);

  const canonical = id.toLowerCase();

  if (scheme === "subspace" && id !== canonical) return null;

  return `/api/v1/issues/${area}/${canonical}`;
}

/** Distinct issue images in Markdown order. Links and code are not images. */
export function issueImageUrls(content: string) {
  const parser = sharedMarkdownParser({ origin: null, fileImages: "inline" });
  const urls = new Set<string>();

  void parser.walkTokens(parser.lexer(content), (token) => {
    if (token.type !== "image" || typeof token.href !== "string") return;
    const url = fileTarget(token.href, "media");

    if (url !== null && isIssueFileUrl(url)) urls.add(url);
  });

  return [...urls];
}

function titleAttribute(title: string | null | undefined): string {
  return title === null || title === undefined || title === ""
    ? ""
    : ` title="${escapeHtml(title)}"`;
}

/** The file name attribute for an issue-file image, when it has alt text. */
function fileNameAttribute(text: string): string {
  const name = text.trim();

  return name === "" ? "" : ` ${FILE_NAME_ATTRIBUTE}="${escapeHtml(name)}"`;
}

function renderImage(
  { href, text, title }: Tokens.Image,
  options: MarkdownParserOptions,
): string {
  const target = fileTarget(href, "media");
  const alt = text.trim() === "" ? "Image" : text;

  if (target === null)
    return `<span class="${MARKDOWN_CLASSES.imageLink}">${escapeHtml(imageLabel(text))}</span>`;

  const name = isMarkdownFileUrl(target) ? fileNameAttribute(text) : "";

  if (isIssueFileUrl(target) && options.fileImages === "inline") {
    return `<img class="${MARKDOWN_CLASSES.fileImage}" ${FILE_IMAGE_SOURCE_ATTRIBUTE}="${escapeHtml(target)}" alt="${escapeHtml(alt)}"${titleAttribute(title)}${name}>`;
  }

  const newTab = isExternalHref(target, options.origin)
    ? ' target="_blank" rel="noopener noreferrer"'
    : "";

  return `<a class="${MARKDOWN_CLASSES.imageLink}" href="${escapeHtml(target)}"${titleAttribute(title)}${newTab}${name}>${escapeHtml(imageLabel(text))}</a>`;
}

function renderer(options: MarkdownParserOptions): RendererObject {
  return {
    html: ({ text }) => escapeHtml(text),
    heading({ tokens, depth }) {
      const level = Math.min(LOWEST_HEADING, depth + HEADING_OFFSET);

      return `<h${level}>${this.parser.parseInline(tokens)}</h${level}>\n`;
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      const target = fileTarget(href, "attachments");

      if (target === null)
        return `<span class="${MARKDOWN_CLASSES.blockedLink}">${text}</span>`;

      const newTab = isExternalHref(target, options.origin)
        ? ' target="_blank" rel="noopener noreferrer"'
        : "";

      return `<a href="${escapeHtml(target)}"${titleAttribute(title)}${newTab}>${text}</a>`;
    },
    image: (token) => renderImage(token, options),
    checkbox: ({ checked }) =>
      checked
        ? `<span class="${MARKDOWN_CLASSES.task} ${MARKDOWN_CLASSES.taskDone}" role="img" aria-label="Done">✓</span> `
        : `<span class="${MARKDOWN_CLASSES.task}" role="img" aria-label="Not done"></span> `,
  };
}

/** A marked instance with the app's rules; the HTML it gives still goes through the sanitiser. */
export function createMarkdownParser(options: MarkdownParserOptions): Marked {
  return new Marked({
    gfm: true,
    breaks: false,
    async: false,
    renderer: renderer(options),
    extensions: [mentionExtension, leafExtension],
  });
}

const sharedParsers = new Map<string, Marked>();

/** The parser for `options`, built once and shared by every render with the same options. */
export function sharedMarkdownParser(options: MarkdownParserOptions): Marked {
  const key = JSON.stringify([options.origin, options.fileImages]);
  let parser = sharedParsers.get(key);

  if (parser === undefined) {
    parser = createMarkdownParser(options);
    sharedParsers.set(key, parser);
  }

  return parser;
}
