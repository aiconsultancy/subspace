/**
 * The page a Word document is drawn into: a frame sandboxed without
 * scripts, light grey behind white pages with 24px gaps in both themes,
 * as Word shows them.
 */

/** The light theme's page-behind colour, read from the theme so no colour lives here. */
function lightCanvasColour() {
  const probe = document.createElement("div");

  probe.className = "light";
  probe.hidden = true;
  document.body.append(probe);

  const colour = getComputedStyle(probe).getPropertyValue("--muted").trim();

  probe.remove();

  return colour === "" ? "Canvas" : colour;
}

/**
 * Adds the page styles and a fresh place to draw into, returned with the
 * element that holds docx-preview's styles. Remove `host` to undo.
 */
export function prepareWordFrame(frameDocument: Document) {
  const canvas = lightCanvasColour();
  const style = frameDocument.createElement("style");

  style.textContent = [
    `html, body { margin: 0; background: ${canvas}; color-scheme: light; }`,
    `.docx-wrapper { background: ${canvas} !important; padding: 24px !important; }`,
    ".docx-wrapper > section.docx { margin-bottom: 24px !important; }",
  ].join("\n");

  frameDocument.head.replaceChildren(style);

  const host = frameDocument.createElement("div");
  const styles = frameDocument.createElement("div");
  const content = frameDocument.createElement("div");

  host.append(styles, content);
  frameDocument.body.replaceChildren(host);

  return { host, styles, content };
}
