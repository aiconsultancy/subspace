import { safeHref } from "@/lib/markdown/safe-href.ts";

/** A message is text and blocks of code; text holds links, code and stress. */
export type MessageBlock =
  | { readonly type: "code"; readonly text: string }
  | { readonly type: "text"; readonly parts: readonly MessagePart[] };

export interface MessagePart {
  readonly type: "code" | "link" | "strong" | "text";
  readonly text: string;
  /** Where in the message it starts, which tells it from its like. */
  readonly at: number;
}

/** A fence on lines of its own, with or without a language. */
const fences = /^```[^\n`]*\n([\s\S]*?)\n?```[ \t]*$/gmu;

/** Code first: nothing inside it is anything else. */
const inline =
  /`(?<code>[^`\n]+)`|(?<link>https?:\/\/[^\s<>"'`]+)|\*\*(?<strong>[^*\n]+)\*\*/giu;

/** Punctuation that ends the sentence and not the address. */
const afterLink = /[.,;:!?…]+$/u;

function withoutPunctuation(link: string): string {
  const text = link.replace(afterLink, "");

  // `(https://example.com)` closes the sentence's bracket, not the address's.
  return text.endsWith(")") && !text.includes("(")
    ? withoutPunctuation(text.slice(0, -1))
    : text;
}

function readParts(text: string, start: number): MessagePart[] {
  const parts: MessagePart[] = [];
  let at = 0;

  const add = (type: MessagePart["type"], part: string, from: number) => {
    if (part !== "") parts.push({ type, text: part, at: start + from });
  };

  for (const { 0: whole, index, groups } of text.matchAll(inline)) {
    const code = groups?.["code"];
    const strong = groups?.["strong"];
    const link = withoutPunctuation(groups?.["link"] ?? "");

    if (link !== "" && safeHref(link) === null) continue;

    add("text", text.slice(at, index), at);

    if (code !== undefined) add("code", code, index);
    else if (strong === undefined) add("link", link, index);
    else add("strong", strong, index);

    at = index + (link === "" ? whole.length : link.length);
  }

  add("text", text.slice(at), at);

  return parts;
}

/** What a message's plain text holds. None of it is ever read as HTML. */
export function readMessage(text: string): MessageBlock[] {
  const blocks: MessageBlock[] = [];
  let at = 0;

  const addText = (end: number) => {
    const between = text.slice(at, end).replaceAll(/^\n|\n$/gu, "");

    if (between.trim() !== "")
      blocks.push({ type: "text", parts: readParts(between, at) });
  };

  for (const { 0: whole, 1: code = "", index } of text.matchAll(fences)) {
    addText(index);
    blocks.push({ type: "code", text: code });
    at = index + whole.length;
  }

  addText(text.length);

  return blocks;
}
