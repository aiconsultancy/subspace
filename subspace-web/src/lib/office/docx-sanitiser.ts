/**
 * Makes the page docx-preview drew from a Word document inert: nothing in
 * it can run, load from elsewhere, submit or navigate the app.
 *
 * Why the DOM docx-preview produces, rather than the document's XML before
 * rendering: docx-preview turns many OOXML constructs into markup
 * (hyperlink relationships, images, shapes, fields, altChunks), and a
 * sanitiser on the XML would have to predict how it reads each one. The
 * drawn DOM is the one thing that reaches the page, so checking it catches
 * every route there, including ones a future docx-preview adds. It runs in
 * place, keeping the layout and styles docx-preview drew; a generic HTML
 * sanitiser would drop the `<style>` elements the layout needs and does not
 * police URLs inside CSS.
 *
 * The rules:
 *
 * - elements that run, load, embed or submit are removed (`script`,
 *   `iframe`, `object`, `embed`, `form` and its controls, `base`, `link`,
 *   `meta`, media, SVG animation and `foreignObject`, and the like);
 * - event handler attributes (`on…`), `srcdoc`, `srcset`, `action`,
 *   `formaction`, `ping` and other loading attributes are removed;
 * - links keep `http:`, `https:` and `mailto:` targets, which open in a new
 *   tab without an opener or referrer, and `#` targets inside the document;
 *   any other link (`javascript:`, `data:`, `file:`) loses its target;
 * - images and other resources keep only `data:image/…` and `blob:` URLs;
 * - CSS keeps `url()` only for `data:` and `blob:` URLs, and loses
 *   `@import`, `expression()`, `behavior` and `-moz-binding`.
 *
 * Use it with the frame sandboxed without `allow-scripts`, as a second line.
 */

/** Elements removed with everything in them. */
const REMOVED_ELEMENTS: ReadonlySet<string> = new Set([
  "animate",
  "animatemotion",
  "animatetransform",
  "applet",
  "audio",
  "base",
  "button",
  "embed",
  "foreignobject",
  "form",
  "frame",
  "frameset",
  "iframe",
  "input",
  "link",
  "meta",
  "noscript",
  "object",
  "option",
  "portal",
  "script",
  "select",
  "set",
  "source",
  "template",
  "textarea",
  "track",
  "video",
]);

/** Attributes that load, submit or run, removed wherever they appear. */
const REMOVED_ATTRIBUTES: ReadonlySet<string> = new Set([
  "action",
  "archive",
  "background",
  "codebase",
  "data",
  "dynsrc",
  "formaction",
  "imagesrcset",
  "lowsrc",
  "ping",
  "poster",
  "srcdoc",
  "srcset",
]);

/** Attributes holding a resource URL, which may only be `data:image/…` or `blob:`. */
const RESOURCE_ATTRIBUTES: ReadonlySet<string> = new Set(["href", "src"]);

/** The last code point browsers strip from URLs as whitespace or control. */
const LAST_STRIPPED = 32;

/** A URL as a browser reads it: without whitespace and control characters, in lower case. */
function normalisedUrl(value: string): string {
  return Array.from(value)
    .filter((character) => (character.codePointAt(0) ?? 0) > LAST_STRIPPED)
    .join("")
    .toLowerCase();
}

/** True for a link that may open: web pages and e-mail. */
export function isOpenableLink(href: string): boolean {
  const url = normalisedUrl(href);

  return (
    url.startsWith("http:") ||
    url.startsWith("https:") ||
    url.startsWith("mailto:")
  );
}

/** True for a resource URL a document may keep: an inline image, an object URL or a place in the document. */
export function isInlineResource(url: string): boolean {
  const normalised = normalisedUrl(url);

  return (
    normalised.startsWith("data:image/") ||
    normalised.startsWith("blob:") ||
    normalised.startsWith("#")
  );
}

function isInlineCssUrl(target: string): boolean {
  const url = normalisedUrl(target);

  return url.startsWith("data:") || url.startsWith("blob:");
}

function cleanCss(css: string): string {
  return css
    .replaceAll(/@import[^;]*;?/giu, "")
    .replaceAll(/(?:expression|(?:-webkit-)?image-set)\s*\(/giu, "invalid(")
    .replaceAll(/(?:-moz-binding|behavior)\s*:/giu, "invalid:")
    .replaceAll(
      /url\(\s*(["']?)(.*?)\1\s*\)/giu,
      (match, _quote: string, target: string) =>
        isInlineCssUrl(target) ? match : "none",
    );
}

/** CSS with its escapes (`\75 rl(`) written out, to see what a browser would read. */
function decodeCssEscapes(css: string): string {
  return css
    .replaceAll(/\\([0-9a-f]{1,6})\s?/giu, (_match, hex: string) =>
      String.fromCodePoint(Math.min(Number.parseInt(hex, 16), MAX_CODE_POINT)),
    )
    .replaceAll(/\\(.)/gsu, "$1");
}

/** The highest Unicode code point. */
const MAX_CODE_POINT = 1_114_111;

/**
 * CSS without imports, scripted values or URLs to anything but inline data.
 * CSS that hides one of those behind escapes is dropped whole.
 */
export function sanitiseCss(css: string): string {
  const cleaned = cleanCss(css);

  if (!css.includes("\\")) return cleaned;

  // What is left must stay clean once its escapes are read.
  const decoded = decodeCssEscapes(cleaned);

  return cleanCss(decoded) === decoded ? cleaned : "";
}

/** What a pass removed, for tests and diagnostics. */
export interface SanitiseReport {
  removedElements: number;
  removedAttributes: number;
  disabledLinks: number;
}

function sanitiseLink(link: Element, report: SanitiseReport): void {
  const href = link.getAttribute("href")?.trim() ?? "";

  for (const attribute of Array.from(link.attributes)) {
    if (attribute.localName === "href" && attribute.name !== "href") {
      link.removeAttribute(attribute.name);
    }
  }

  if (href.startsWith("#") && href.length > 1) {
    link.removeAttribute("target");

    return;
  }

  if (isOpenableLink(href)) {
    link.setAttribute("target", "_blank");
    link.setAttribute("rel", "noopener noreferrer");

    return;
  }

  if (link.hasAttribute("href")) report.disabledLinks += 1;

  link.removeAttribute("href");
  link.removeAttribute("target");
}

function sanitiseAttributes(element: Element, report: SanitiseReport): void {
  const isLink = element.localName.toLowerCase() === "a";

  for (const attribute of Array.from(element.attributes)) {
    const name = attribute.localName.toLowerCase();
    const loads = REMOVED_ATTRIBUTES.has(name) || name.startsWith("on");

    const badResource =
      RESOURCE_ATTRIBUTES.has(name) &&
      !isLink &&
      !isInlineResource(attribute.value);

    if (loads || badResource) {
      element.removeAttribute(attribute.name);
      report.removedAttributes += 1;
    } else if (name === "style") {
      element.setAttribute(attribute.name, sanitiseCss(attribute.value));
    }
  }

  if (isLink) sanitiseLink(element, report);
}

/**
 * Makes a drawn Word document inert, in place, and says what it removed.
 * Pass the frame's document, or the elements docx-preview drew into.
 */
export function sanitiseDocxDom(root: Document | Element): SanitiseReport {
  const report: SanitiseReport = {
    removedElements: 0,
    removedAttributes: 0,
    disabledLinks: 0,
  };

  const elements = Array.from(root.querySelectorAll("*"));

  // By shape, so an element from the frame's own realm counts too.
  if ("tagName" in root) sanitiseAttributes(root, report);

  for (const element of elements) {
    // Inside an element already removed.
    if (!root.contains(element)) continue;

    if (REMOVED_ELEMENTS.has(element.localName.toLowerCase())) {
      element.remove();
      report.removedElements += 1;
      continue;
    }

    sanitiseAttributes(element, report);

    if (element.localName.toLowerCase() === "style") {
      element.textContent = sanitiseCss(element.textContent);
    }
  }

  return report;
}
