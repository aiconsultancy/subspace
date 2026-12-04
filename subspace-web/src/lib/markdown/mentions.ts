import { escapeHtml } from "./safe-href.ts";

import type { TokenizerAndRendererExtension } from "marked";

/**
 * Mentions as the API writes them in Markdown: `@[Label](member:<uuid>)`.
 * They show as `@Label` in a span that carries the member's id, never as a
 * link.
 */

/** A mention at the start of the text: the label (no `]` or line break) and the member's id. */
export const MENTION_PATTERN =
  /^@\[([^\]\n]{1,200})\]\(member:([0-9a-f-]{36})\)/iu;

/** The class of a rendered mention. */
export const MENTION_CLASS = "mention";

/** The attribute holding a mention's member id. */
export const MENTION_MEMBER_ATTRIBUTE = "data-member-id";

function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The marked extension that reads and renders mentions. */
export const mentionExtension: TokenizerAndRendererExtension = {
  name: "mention",
  level: "inline",
  // Marked ignores a negative start, so -1 (no mention ahead) is fine.
  start: (source) => source.indexOf("@["),
  tokenizer: (source) => {
    const match = MENTION_PATTERN.exec(source);

    if (match === null) return;

    const [raw, label = "", memberId = ""] = match;

    return { type: "mention", raw, label, memberId: memberId.toLowerCase() };
  },
  renderer: (token) => {
    const label: unknown = token["label"];
    const memberId: unknown = token["memberId"];

    return `<span class="${MENTION_CLASS}" ${MENTION_MEMBER_ATTRIBUTE}="${escapeHtml(stringField(memberId))}">@${escapeHtml(stringField(label))}</span>`;
  },
};
