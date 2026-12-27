import { safeHref } from "@/lib/markdown/safe-href.ts";

import { readableText } from "./readable-text.ts";

/** A piece of a message; `at` is about where it starts, and no other's. */
export type MessagePart = { readonly at: number } & (
  | {
      readonly type: "channel" | "code" | "link" | "text";
      readonly text: string;
    }
  | { readonly type: "strong"; readonly parts: readonly MessagePart[] }
);

/** A message is text and blocks of code; text holds links, code and stress. */
export type MessageBlock = { readonly at: number } & (
  | { readonly type: "code"; readonly text: string }
  | { readonly type: "text"; readonly parts: readonly MessagePart[] }
);

/** A fence on lines of its own, with or without a language. */
const fences = /^```[^\n`]*\n([\s\S]*?)\n?```[ \t]*$/gmu;

/** Code first: nothing inside it is anything else. */
const inline = new RegExp(
  [
    String.raw`(?<!\x60)(?<ticks>\x60+)(?!\x60)(?<code>.+?)(?<!\x60)\k<ticks>(?!\x60)`,
    String.raw`(?<![\p{L}\p{N}])(?<link>https?:\/\/[^\s<>"'\x60]+)`,
    String.raw`(?<![\p{L}\p{N}_/#&\-])(?<channel>#[^\s,#]+)`,
    String.raw`(?<![\p{L}\p{N}*])\*\*(?=\S)(?<strong>.+?)(?<=\S)\*\*(?![\p{L}\p{N}*])`,
  ].join("|"),
  "giu",
);

/** Punctuation that ends the sentence and not the address or the name. */
const closing = /[.,;:!?…*'"’”]+$/u;

function withoutPunctuation(word: string): string {
  const text = word.replace(closing, "");

  // `(https://example.com)` closes the sentence's bracket, not the address's.
  return text.endsWith(")") && text.split(")").length > text.split("(").length
    ? withoutPunctuation(text.slice(0, -1))
    : text;
}

/** An address with a user name in it reads as another site than it opens. */
const hasUserName = (address: string) => /^https?:\/\/[^/?#]*@/iu.test(address);

function readParts(text: string, start: number): MessagePart[] {
  const parts: MessagePart[] = [];
  let read = 0;

  const addText = (end: number) => {
    if (end > read)
      parts.push({
        type: "text",
        text: text.slice(read, end),
        at: start + read,
      });
  };

  for (const { 0: whole, index, groups } of text.matchAll(inline)) {
    const code = groups?.["code"];
    const strong = groups?.["strong"];
    const link = withoutPunctuation(groups?.["link"] ?? "");
    const channel = withoutPunctuation(groups?.["channel"] ?? "");
    const at = start + index;

    if (link !== "" && (hasUserName(link) || safeHref(link) === null)) continue;

    addText(index);
    read = index + (link || channel || whole).length;

    if (code !== undefined) parts.push({ type: "code", text: code, at });
    else if (strong !== undefined)
      parts.push({ type: "strong", parts: readParts(strong, at + 2), at });
    else if (link === "") parts.push({ type: "channel", text: channel, at });
    else parts.push({ type: "link", text: link, at });
  }

  addText(text.length);

  return parts;
}

/** What a message holds. None of it is ever read as HTML. */
export function readMessage(message: string): MessageBlock[] {
  const text = readableText(message);
  const blocks: MessageBlock[] = [];
  let at = 0;

  const addText = (end: number) => {
    const between = text.slice(at, end).replaceAll(/^\n+|\n+$/gu, "");

    if (between.trim() !== "")
      blocks.push({ type: "text", parts: readParts(between, at), at });
  };

  for (const { 0: whole, 1: code = "", index } of text.matchAll(fences)) {
    addText(index);
    blocks.push({ type: "code", text: code, at: index });
    at = index + whole.length;
  }

  addText(text.length);

  return blocks;
}
