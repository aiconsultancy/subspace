/** One IRC message: `@tags :source COMMAND params`. */
export interface IrcMessage {
  readonly tags: ReadonlyMap<string, string>;
  /** `nick!user@host`, or a server's name. */
  readonly source: string | null;
  readonly command: string;
  readonly params: readonly string[];
}

const escapes: Readonly<Record<string, string>> = {
  ":": ";",
  s: " ",
  r: "\r",
  n: "\n",
};

function unescapeTag(value: string) {
  return value.replaceAll(
    /\\(.?)/gsu,
    (_, escaped: string) => escapes[escaped] ?? escaped,
  );
}

function escapeTag(value: string) {
  return value
    .replaceAll("\\", String.raw`\\`)
    .replaceAll(";", String.raw`\:`)
    .replaceAll(" ", String.raw`\s`)
    .replaceAll("\r", String.raw`\r`)
    .replaceAll("\n", String.raw`\n`);
}

/** The first word of `text` and what follows its spaces. */
function splitWord(text: string): readonly [string, string] {
  const space = text.indexOf(" ");

  return space === -1
    ? [text, ""]
    : [text.slice(0, space), text.slice(space).replace(/^ +/u, "")];
}

function parseTags(section: string) {
  const tags = new Map<string, string>();

  for (const item of section.split(";")) {
    const equals = item.indexOf("=");
    const key = equals === -1 ? item : item.slice(0, equals);

    if (key !== "")
      tags.set(key, equals === -1 ? "" : unescapeTag(item.slice(equals + 1)));
  }

  return tags;
}

function parseParams(text: string) {
  const params: string[] = [];
  let rest = text;

  while (rest !== "") {
    if (rest.startsWith(":")) {
      params.push(rest.slice(1));
      break;
    }

    const [word, tail] = splitWord(rest);

    params.push(word);
    rest = tail;
  }

  return params;
}

/** Reads one line without its line ending; null when it is no IRC message. */
export function parseMessage(line: string): IrcMessage | null {
  let rest = line.replace(/[\r\n]+$/u, "");
  let tags: ReadonlyMap<string, string> = new Map();
  let source: string | null = null;

  if (rest.startsWith("@")) {
    const [section, tail] = splitWord(rest.slice(1));

    tags = parseTags(section);
    rest = tail;
  }

  if (rest.startsWith(":")) [source, rest] = splitWord(rest.slice(1));

  const [command, params] = splitWord(rest);

  return /^(?:[A-Za-z]+|\d{3})$/u.test(command)
    ? {
        tags,
        source,
        command: command.toUpperCase(),
        params: parseParams(params),
      }
    : null;
}

export type Tags = Readonly<Record<string, string>>;

/** The line for one message, without its line ending. */
export function formatMessage(
  command: string,
  params: readonly string[],
  tags: Tags = {},
) {
  const section = Object.keys(tags)
    .toSorted()
    .map((key) => {
      const value = tags[key] ?? "";

      return value === "" ? key : `${key}=${escapeTag(value)}`;
    })
    .join(";");

  const words = params.map((param, index) =>
    index === params.length - 1 && (param === "" || /^:| /u.test(param))
      ? `:${param}`
      : param,
  );

  return [section === "" ? [] : `@${section}`, command, words].flat().join(" ");
}

/** The nick a message came from; null when a server sent it. */
export function senderNick({ source }: IrcMessage) {
  if (source === null) return null;

  const end = source.indexOf("!");

  if (end !== -1) return source.slice(0, end);

  return /[.:]/u.test(source) ? null : source;
}

/** Names compare without ASCII case, as the fleet's IRC server compares them. */
export function foldName(name: string) {
  return name.replaceAll(/[A-Z]+/gu, (upper) => upper.toLowerCase());
}
