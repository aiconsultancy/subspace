/**
 * Which link targets Markdown may keep: web pages, e-mail, places in the
 * page, and paths inside the app. Anything else (`javascript:`, `data:`,
 * `file:`, `member:`) is not a link.
 */

/** Text that goes into HTML, escaped for both text and attribute values. */
export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const LAST_CONTROL = 31;
const DELETE = 127;

function hasControlCharacter(text: string): boolean {
  return Array.from(text).some((character) => {
    const code = character.codePointAt(0) ?? 0;

    return code <= LAST_CONTROL || code === DELETE;
  });
}

const OPENABLE_PROTOCOLS: ReadonlySet<string> = new Set([
  "http:",
  "https:",
  "mailto:",
]);

/**
 * The link target to keep, or `null` when the link should not be one:
 *
 * - an app path such as `/issues/PLAT-12`, but not `//host` or `/\host`,
 *   which browsers read as another site, nor one with control characters,
 *   which browsers drop;
 * - a place in the page, `#notes`;
 * - an absolute `http:`, `https:` or `mailto:` URL, normalised.
 */
export function safeHref(href: string | null | undefined): string | null {
  const value = href?.trim() ?? "";

  if (value === "") return null;

  if (value.startsWith("/")) {
    const otherSite = value.startsWith("//") || value.startsWith("/\\");

    return otherSite || hasControlCharacter(value) ? null : value;
  }

  if (value.startsWith("#")) return hasControlCharacter(value) ? null : value;

  if (!URL.canParse(value)) return null;

  const url = new URL(value);

  return OPENABLE_PROTOCOLS.has(url.protocol) ? url.href : null;
}

/**
 * True for a web link to another site, which opens in a new tab. Links to
 * the app's own origin, app paths, places in the page and e-mail are not.
 */
export function isExternalHref(href: string, origin: string | null): boolean {
  if (!/^https?:/iu.test(href)) return false;

  return origin === null || !href.startsWith(`${origin}/`);
}
