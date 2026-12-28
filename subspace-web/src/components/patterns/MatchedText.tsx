export interface MatchedTextProps {
  readonly text: string;
  /** What was searched for; the first place it appears is marked, whatever its case. */
  readonly term: string;
}

/** The first match in the text as it is: its lower case can have another length. */
function firstMatch(text: string, term: string) {
  if (term === "") return null;

  const literal = term.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`);

  return new RegExp(literal, "iu").exec(text);
}

/** Text from a search result, with the words that matched marked. */
export function MatchedText({ text, term }: MatchedTextProps) {
  const match = firstMatch(text, term);

  if (match === null) return text;

  const [found] = match;

  return (
    <>
      {text.slice(0, match.index)}
      <mark className="rounded-xs bg-primary/15 text-strong">{found}</mark>
      {text.slice(match.index + found.length)}
    </>
  );
}
