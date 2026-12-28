/** A letter, a digit or one of the other characters a nick may hold. */
const nickCharacter = String.raw`[\p{Alphabetic}\p{N}[\]\\\x60_^{|}\-]`;
const wholeNick = new RegExp(`^${nickCharacter}+$`, "u");
const otherCharacter = new RegExp(`(?!@|${nickCharacter}).`, "su");

export const isNick = (name: string) => wholeNick.test(name);

/** `text` cut at every character that is neither `@` nor part of a nick. */
export const nickParts = (text: string) => text.split(otherCharacter);

/** Finds `nick` as a whole word, ignoring case. */
export function nickPattern(nick: string) {
  const literal = nick.replaceAll(/[\\^$.*+?()[\]{}|/]/gu, String.raw`\$&`);

  return new RegExp(
    `(?<!${nickCharacter})${literal}(?!${nickCharacter})`,
    "iu",
  );
}
