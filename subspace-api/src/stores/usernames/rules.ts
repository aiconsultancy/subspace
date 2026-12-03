/**
 * Usernames: one handle per person, which is also their IRC account name. People and agents share
 * one namespace per organisation, compared without regard to case; an agent's username is its IRC
 * nick. An allocated username is lower-case ASCII letters and digits, starts with a letter and has
 * at most 32 characters, which Ergo accepts as an account name.
 */
export const maxUsernameLength = 32;
export const allocatedUsername = /^[a-z][a-z0-9]{0,31}$/u;

/** Ergo's service names and its guest nick, which no person or agent may take. */
export const builtInReservedUsernames: ReadonlySet<string> = new Set([
  "nickserv",
  "chanserv",
  "operserv",
  "hostserv",
  "histserv",
  "botserv",
  "memoserv",
  "global",
  "guest",
]);

/**
 * A name's canonical form: ASCII letters in lower case and nothing else changed, as Ergo's ascii
 * case mapping compares account names. The database uses the same form, `usernameKey`, whatever
 * its locale.
 */
export const canonicalName = (name: string) =>
  name.replace(/[A-Z]/gu, (letter) => String.fromCharCode(letter.charCodeAt(0) + 32));

/** Whether a name is reserved: an IRC service, `guest`, any `guest-` name or an operator name. */
export function isReservedUsername(name: string, reserved: ReadonlySet<string>) {
  const lower = canonicalName(name);
  return builtInReservedUsernames.has(lower) || lower.startsWith("guest-") || reserved.has(lower);
}

/** Letters that do not decompose into an ASCII letter and a diacritic. */
const foldedLetters: Readonly<Record<string, string>> = {
  ß: "ss",
  æ: "ae",
  œ: "oe",
  ø: "o",
  đ: "d",
  ð: "d",
  þ: "th",
  ł: "l",
  ı: "i",
  ħ: "h",
  ŧ: "t",
  ŋ: "n",
  ĸ: "k",
  ŀ: "l",
  ſ: "s",
};

/** The lower-case ASCII letters and digits of a name, with diacritics folded and the rest dropped. */
export function foldName(value: string) {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]/gu, (character) => foldedLetters[character] ?? "");
}

/** A folded first name from its first letter, at most 32 characters. */
const firstName = (value: string) =>
  foldName(value)
    .replace(/^[0-9]+/u, "")
    .slice(0, maxUsernameLength);

/** The first word that folds to a first name, and the words after it as the surname. */
function fromWords(words: readonly string[], surname?: string) {
  const index = words.findIndex((word) => firstName(word) !== "");
  if (index < 0) return undefined;
  return {
    first: firstName(words[index]!),
    surname: foldName(surname ?? words.slice(index + 1).join("")),
  };
}

/** The name words of `name`. "Quarrie, Tamsin" names the surname first. */
function splitName(name: string) {
  const comma = name.indexOf(",");
  if (comma < 0) return fromWords(name.split(/\s+/u));
  return fromWords(name.slice(comma + 1).split(/\s+/u), name.slice(0, comma));
}

/** The words of an e-mail local part, such as `tamsin.quarrie+tag`. */
function splitEmail(email: string) {
  const local = email.slice(0, Math.max(email.lastIndexOf("@"), 0)).split("+", 1)[0]!;
  return fromWords(local.split(/[._-]+/u));
}

/** Where a person's username comes from. Only the profile; never their identity. */
export interface NameSource {
  readonly givenName?: string | null;
  readonly familyName?: string | null;
  readonly name?: string | null;
  readonly email?: string | null;
}

/**
 * The first name and surname a username is made from: the given and family names, else the
 * words of the display name, else the e-mail local part read as `first.last`, else `user`.
 */
export function nameParts(source: NameSource) {
  const fromName = source.name ? splitName(source.name) : undefined;
  const given = firstName(source.givenName ?? "");
  if (given) {
    return { first: given, surname: foldName(source.familyName ?? "") || fromName?.surname || "" };
  }
  return (
    fromName ??
    (source.email ? splitEmail(source.email) : undefined) ?? { first: "user", surname: "" }
  );
}

/**
 * Usernames to try, in order: the first name, then the first name with successive letters of the
 * surname (`tamsin`, `tamsinq`, `tamsinqu`), then the first name with a number from 2 (`tamsin2`), all within
 * 32 characters.
 */
export function* usernameCandidates(parts: { first: string; surname: string }) {
  const { first, surname } = parts;
  yield first;
  for (let length = 1; length <= surname.length; length++) {
    if (first.length + length > maxUsernameLength) break;
    yield first + surname.slice(0, length);
  }
  for (let number = 2; ; number++) {
    const suffix = String(number);
    yield first.slice(0, maxUsernameLength - suffix.length) + suffix;
  }
}

/**
 * A username an administrator sets, for a person or as an agent's IRC nick: a letter, then
 * letters, digits, `-` or `_`, at most 32, the account names the IRC server's sign-in script
 * accepts.
 */
export const settableUsername = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/u;

/** Why an explicit username could not be set or released. Safe to show to the administrator. */
export class UsernameRefused extends Error {}
