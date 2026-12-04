import { fxHashOf } from "./fx-hash.ts";

/**
 * Initials for avatars: the first letters of the first two words, or the
 * first two characters of a single word, upper-cased. Empty for a blank
 * name.
 */
export function initialsOf(name: string) {
  const words = name
    .trim()
    .split(/\s+/u)
    .filter((word) => word !== "");

  const [first, second] = words;

  if (first === undefined) return "";

  if (second === undefined)
    return Array.from(first).slice(0, 2).join("").toLocaleUpperCase("en-GB");

  return `${Array.from(first)[0] ?? ""}${Array.from(second)[0] ?? ""}`.toLocaleUpperCase(
    "en-GB",
  );
}

/** The first word of a display name, for greetings. */
export function firstNameOf(name: string) {
  return name.trim().split(/\s+/u)[0] ?? "";
}

/**
 * The avatar hue for a set of initials, in degrees: one of twelve steps
 * of 30°, picked by FxHash exactly as the desktop app picks it.
 */
export function avatarHueOf(initials: string) {
  return Number(fxHashOf(initials) % 12n) * 30;
}
