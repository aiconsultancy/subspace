/**
 * Pairing invites and device labels, as the person types them. Light on
 * purpose: the pairing page imports this before any key code loads.
 */

/** Every invite starts with its version, `spair1.`. */
export const invitePrefix = "spair1.";

/** `spair1.` and the unpadded base64url of 48 bytes: 71 characters. */
const invitePattern = /^spair1\.[A-Za-z0-9_-]{64}$/u;

/** The API's limit for a device label. */
export const labelMaxLength = 120;

/**
 * The invite in pasted text, without surrounding or wrapped-line
 * whitespace, or undefined when it does not have an invite's shape. The
 * rest of an invite is opaque: only the API can tell whether it works.
 */
export function readInvite(text: string) {
  const invite = text.replaceAll(/\s+/gu, "");

  return invitePattern.test(invite) ? invite : undefined;
}

/** Read the Desktop handoff once from the response to its local form POST. */
export function takeDesktopInvite() {
  const handoff = document.querySelector<HTMLMetaElement>(
    'meta[name="subspace-desktop-invite"]',
  );

  if (!handoff) return;

  const invite = readInvite(handoff.content);

  handoff.remove();

  return invite;
}

const firstPrintable = 0x20;
const deleteCharacter = 0x7f;

/** Control characters (C0 and DEL), which the API refuses, become spaces. */
function withoutControls(text: string) {
  return Array.from(text, (character) => {
    const code = character.codePointAt(0) ?? 0;

    return code < firstPrintable || code === deleteCharacter ? " " : character;
  }).join("");
}

/**
 * A label the API accepts: one trimmed line of at most 120 characters
 * without control characters, or null for none.
 */
export function normaliseLabel(text: string) {
  const label = withoutControls(text)
    .replaceAll(/\s+/gu, " ")
    .trim()
    .slice(0, labelMaxLength)
    .trim();

  return label === "" ? null : label;
}

interface BrowserHints {
  readonly userAgent: string;
  readonly platform?: string | undefined;
}

const browsers: readonly (readonly [RegExp, string])[] = [
  [/\bEdg(?:e|A|iOS)?\//u, "Edge"],
  [/\b(?:Firefox|FxiOS)\//u, "Firefox"],
  [/\b(?:OPR|Opera)\//u, "Opera"],
  [/\b(?:Chrome|CriOS|Chromium)\//u, "Chrome"],
  [/\bVersion\/[\d.]+.*Safari\//u, "Safari"],
];

const platforms: readonly (readonly [RegExp, string])[] = [
  [/\b(?:iPhone|iPod)\b/u, "iPhone"],
  [/\biPad\b/u, "iPad"],
  [/\bAndroid\b/u, "Android"],
  [/\bCrOS\b/u, "ChromeOS"],
  [/\b(?:Mac OS X|Macintosh|macOS)\b/u, "macOS"],
  [/\bWindows\b/u, "Windows"],
  [/\b(?:Linux|X11)\b/u, "Linux"],
];

function first(table: readonly (readonly [RegExp, string])[], text: string) {
  return table.find(([pattern]) => pattern.test(text))?.[1];
}

/**
 * A default label from the browser's own description, such as "Firefox on
 * macOS", so the person can tell their devices apart in a list.
 */
export function defaultLabel(hints: BrowserHints) {
  const browser = first(browsers, hints.userAgent) ?? "Browser";

  const platform =
    first(platforms, hints.platform ?? "") ?? first(platforms, hints.userAgent);

  return normaliseLabel(platform ? `${browser} on ${platform}` : browser);
}

/** Default device label for the browser that is currently pairing. */
export function browserLabel() {
  return defaultLabel({
    userAgent: navigator.userAgent,
    platform: navigator.platform,
  });
}
