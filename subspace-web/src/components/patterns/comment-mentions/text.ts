import { MENTION_PATTERN } from "@/lib/markdown/mentions.ts";

interface Mention {
  readonly from: number;
  readonly to: number;
  readonly markup: string;
  readonly memberId: string;
}

export interface MentionText {
  readonly text: string;
  readonly mentions: readonly Mention[];
}

const markupPattern = new RegExp(MENTION_PATTERN.source.slice(1), "giu");
export const commentLimit = 50_000;
export const mentionClipboard = "application/x-subspace-comment";

export function readMentionText(source: string): MentionText {
  const markup = source.replaceAll(/\r\n?/gu, "\n");
  const mentions: Mention[] = [];
  let text = "";
  let previous = 0;

  for (const match of markup.matchAll(markupPattern)) {
    const [raw, name, memberId] = match;

    if (name === undefined || memberId === undefined) continue;

    text += markup.slice(previous, match.index);
    const from = text.length;

    text += `@${name}`;
    mentions.push({
      from,
      to: text.length,
      markup: raw,
      memberId: memberId.toLowerCase(),
    });
    previous = match.index + raw.length;
  }

  return { text: text + markup.slice(previous), mentions };
}

export function mentionMarkup(
  model: MentionText,
  from = 0,
  to = model.text.length,
) {
  let markup = "";
  let cursor = from;

  for (const mention of model.mentions) {
    if (mention.from < from || mention.to > to) continue;

    markup += model.text.slice(cursor, mention.from) + mention.markup;
    cursor = mention.to;
  }

  return markup + model.text.slice(cursor, to);
}

export function makeMention(name: string, id: string) {
  const label = name
    .replaceAll(/[\]\r\n]/gu, "")
    .trim()
    .slice(0, 200);

  return readMentionText(`@[${label}](member:${id}) `);
}

/** Replace a selection. Cutting into a mention leaves its surviving letters as plain text. */
export function replaceMentionText(
  model: MentionText,
  from: number,
  to: number,
  insert: MentionText,
) {
  const delta = insert.text.length - (to - from);

  const mentions = [
    ...model.mentions.filter((span) => span.to <= from),
    ...insert.mentions.map((span) => ({
      ...span,
      from: span.from + from,
      to: span.to + from,
    })),
    ...model.mentions.flatMap((span) =>
      span.from >= to
        ? [{ ...span, from: span.from + delta, to: span.to + delta }]
        : [],
    ),
  ];

  return {
    text: model.text.slice(0, from) + insert.text + model.text.slice(to),
    mentions,
  };
}

export const plainText = (text: string): MentionText => ({
  text,
  mentions: [],
});

/** Reconcile a native textarea change, keeping mentions that it did not touch. */
export function editMentionText(
  model: MentionText,
  text: string,
  before: { readonly from: number; readonly to: number },
  after: number,
) {
  const start = Math.min(before.from, after);
  const oldEnd = Math.max(before.to, after + model.text.length - text.length);
  let from = 0;
  let to = model.text.length;
  let end = text.length;

  while (
    from < start &&
    from < to &&
    from < end &&
    model.text[from] === text[from]
  )
    from++;

  while (
    to > oldEnd &&
    to > from &&
    end > from &&
    model.text[to - 1] === text[end - 1]
  ) {
    to--;
    end--;
  }

  return replaceMentionText(model, from, to, plainText(text.slice(from, end)));
}

export function mentionAtBoundary(
  model: MentionText,
  caret: number,
  backward: boolean,
) {
  return model.mentions.find(
    (mention) => (backward ? mention.to : mention.from) === caret,
  );
}

export function mentionQuery(model: MentionText, caret: number) {
  if (model.mentions.some(({ from, to }) => caret > from && caret <= to))
    return null;

  const prefix = model.text.slice(0, caret);
  const match = /(?:^|\s)@([\p{L}\p{M}\p{N}_.-]*)$/u.exec(prefix);
  const text = match?.[1];

  return text === undefined ? null : { text, from: caret - text.length - 1 };
}
