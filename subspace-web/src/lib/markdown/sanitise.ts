import DOMPurify from "dompurify";

import { isIssueFileUrl } from "@/lib/files/file-kind.ts";

import {
  FILE_IMAGE_SOURCE_ATTRIBUTE,
  FILE_NAME_ATTRIBUTE,
} from "./markdown-parser.ts";
import { MENTION_MEMBER_ATTRIBUTE } from "./mentions.ts";
import { safeHref } from "./safe-href.ts";
import { LEAF_ATTRIBUTE } from "./source-positions.ts";

import type { Config } from "dompurify";

/**
 * The second layer over the HTML marked gives: DOMPurify with an allow-list
 * of the elements and attributes the parser writes and nothing else, then
 * checks on the URLs that remain. The parser already escapes raw HTML, so
 * this catches only a parser mistake.
 */

const CONFIG: Config = {
  ALLOWED_TAGS: [
    "a",
    "blockquote",
    "br",
    "code",
    "del",
    "em",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "img",
    "li",
    "ol",
    "p",
    "pre",
    "span",
    "strong",
    "table",
    "tbody",
    "td",
    "th",
    "thead",
    "tr",
    "ul",
  ],
  ALLOWED_ATTR: [
    "align",
    "alt",
    "aria-label",
    "class",
    FILE_IMAGE_SOURCE_ATTRIBUTE,
    FILE_NAME_ATTRIBUTE,
    "href",
    LEAF_ATTRIBUTE,
    MENTION_MEMBER_ATTRIBUTE,
    "rel",
    "role",
    "start",
    "target",
    "title",
  ],
  ALLOW_ARIA_ATTR: false,
  ALLOW_DATA_ATTR: false,
  ALLOW_UNKNOWN_PROTOCOLS: false,
  RETURN_DOM_FRAGMENT: true,
};

/** Drops links and images whose targets the link policy refuses. */
function checkUrls(fragment: DocumentFragment): void {
  for (const link of Array.from(fragment.querySelectorAll("a"))) {
    const href = link.getAttribute("href");

    if (href !== null && safeHref(href) === null) link.removeAttribute("href");
  }

  for (const image of Array.from(fragment.querySelectorAll("img"))) {
    if (!isIssueFileUrl(image.getAttribute(FILE_IMAGE_SOURCE_ATTRIBUTE)))
      image.remove();
  }
}

/** Sanitises the parser's HTML into a fragment of the current document. */
export function sanitiseMarkdownHtml(html: string): DocumentFragment {
  const fragment = DOMPurify.sanitize(html, {
    ...CONFIG,
    RETURN_DOM_FRAGMENT: true,
  });

  // `null` only for markup the parser cannot read, which shows as nothing.
  if (fragment === null) return document.createDocumentFragment();

  checkUrls(fragment);

  return fragment;
}
