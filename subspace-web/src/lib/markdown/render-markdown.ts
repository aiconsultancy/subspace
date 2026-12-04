import { isIssueFileUrl } from "@/lib/files/file-kind.ts";
import {
  REF_KEY_ATTRIBUTE,
  REF_KIND_ATTRIBUTE,
  REF_REVISION_ATTRIBUTE,
  linkRefs,
} from "@/lib/refs/ref-dom.ts";

import {
  FILE_IMAGE_SOURCE_ATTRIBUTE,
  MARKDOWN_CLASSES,
  createMarkdownParser,
} from "./markdown-parser.ts";
import { MENTION_CLASS, MENTION_MEMBER_ATTRIBUTE } from "./mentions.ts";
import { sanitiseMarkdownHtml } from "./sanitise.ts";

import type { MarkdownParserOptions } from "./markdown-parser.ts";
import type { RefKind, RefMatch, RefPattern } from "@/lib/refs/ref-pattern.ts";

/**
 * Renders the API's Markdown to sanitised HTML for the UI to place, and
 * says what is in it: the people mentioned, the keys to resolve, and the
 * issue files it links to or shows.
 *
 * What the UI wires up in the HTML:
 *
 * - keys are `<span data-ref-kind data-ref-key [data-ref-revision]>` with
 *   the key as written. They stay plain text until the UI resolves them:
 *   then it puts a tile in the span's place (or leaves it, if the key does
 *   not resolve). Touching punctuation shares a `ref-group` span with it,
 *   which should not wrap;
 * - mentions are `<span class="mention" data-member-id>`;
 * - links to issue files carry `data-file-index`, their place in `files`.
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
export interface MarkdownReference {
  readonly kind: RefKind;
  readonly key: string;
  readonly projectKey: string;
  readonly revision: number | null;
}

/** An issue file the text links to or shows. */
export interface MarkdownFile {
  /** The API path, `/api/v1/issues/attachments/<id>` or `/api/v1/issues/media/<id>`. */
  readonly url: string;
  /** A name from the link text or the image's alt text, else the last part of the URL. */
  readonly name: string;
  /** The text shows it as an image. */
  readonly image: boolean;
}

export interface RenderedMarkdown {
  /** Sanitised HTML. */
  readonly html: string;
  /** The people mentioned, each once, in order. */
  readonly mentions: readonly MarkdownMention[];
  /** The keys, each once, in order. */
  readonly references: readonly MarkdownReference[];
  /** The issue files, each once, in order; `data-file-index` points here. */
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

function refSpan(document: Document, match: RefMatch): Element {
  const span = document.createElement("span");

  span.setAttribute(REF_KIND_ATTRIBUTE, match.kind);
  span.setAttribute(REF_KEY_ATTRIBUTE, match.key);

  if (match.revision !== null)
    span.setAttribute(REF_REVISION_ATTRIBUTE, String(match.revision));

  span.textContent = match.label;

  return span;
}

function fileName(element: Element, url: string): string {
  const image = element.localName === "img";

  const text = image
    ? (element.getAttribute("alt") ?? "")
    : element.textContent.trim();

  const shown = element.classList.contains(MARKDOWN_CLASSES.imageLink)
    ? /^\[Image: (.*)\]$/su.exec(text)?.[1]
    : text;

  const name = (shown ?? text).trim();

  return name === "" || name === "Image"
    ? url.slice(url.lastIndexOf("/") + 1)
    : name;
}

/** Numbers the issue files in order and lists each once. */
function collectFiles(root: ParentNode): MarkdownFile[] {
  const files: MarkdownFile[] = [];
  const indexes = new Map<string, number>();

  for (const element of Array.from(
    root.querySelectorAll(`a[href], img[${FILE_IMAGE_SOURCE_ATTRIBUTE}]`),
  )) {
    const image = element.localName === "img";

    const url = element.getAttribute(
      image ? FILE_IMAGE_SOURCE_ATTRIBUTE : "href",
    );

    if (isIssueFileUrl(url)) {
      let index = indexes.get(url);

      if (index === undefined) {
        index = files.length;
        indexes.set(url, index);
        files.push({
          url,
          name: fileName(element, url),
          image:
            image || element.classList.contains(MARKDOWN_CLASSES.imageLink),
        });
      }

      element.setAttribute(FILE_INDEX_ATTRIBUTE, String(index));
    }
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

/** Renders Markdown from the API to sanitised HTML and what it holds. Needs a DOM. */
export function renderMarkdown(
  source: string | null | undefined,
  options: RenderMarkdownOptions = {},
): RenderedMarkdown {
  if (source === null || source === undefined || source.trim() === "")
    return EMPTY;

  const parser = createMarkdownParser({
    origin: options.origin === undefined ? pageOrigin() : options.origin,
    fileImages: options.fileImages ?? "inline",
  });

  const fragment = sanitiseMarkdownHtml(parser.parse(source, { async: false }));
  const document = fragment.ownerDocument;
  const references = new Map<string, MarkdownReference>();

  linkRefs(
    fragment,
    options.refPattern ?? null,
    (match) => {
      const { kind, key, projectKey, revision } = match;

      references.set(`${key} ${revision ?? ""}`, {
        kind,
        key,
        projectKey,
        revision,
      });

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
