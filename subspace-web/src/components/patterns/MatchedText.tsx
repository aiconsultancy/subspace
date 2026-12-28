import { escapeRegExp } from "@/lib/escape-reg-exp.ts";

export interface MatchedTextProps {
  readonly text: string;
  /** What was searched for; the first place it appears is marked, whatever its case. */
  readonly term: string;
}

/** "İ" as "i", which finds it in a search. In lower case it would be a character longer. */
function plainI(text: string) {
  return text.replaceAll("İ", "i");
}

/** Where the first match is. A search result has one space for any run of them. */
function firstMatch(text: string, term: string) {
  if (term === "") return null;

  const literal = escapeRegExp(plainI(term)).replaceAll(
    /\s+/gu,
    String.raw`\s+`,
  );

  return new RegExp(literal, "iu").exec(plainI(text));
}

/** Text from a search result, with the words that matched marked. */
export function MatchedText({ text, term }: MatchedTextProps) {
  const match = firstMatch(text, term);

  if (match === null) return text;

  const start = match.index;
  const end = start + match[0].length;

  return (
    <>
      {text.slice(0, start)}
      <mark className="rounded-xs bg-primary/15 text-strong">
        {text.slice(start, end)}
      </mark>
      {text.slice(end)}
    </>
  );
}
