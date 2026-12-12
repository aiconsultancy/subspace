// The stage and its two renderers share CSS-pixel hit regions.
import { keyDelta, wheelDelta } from "./board-scroll.js";
import { fleetTier } from "./camera.js";
import { hitContains } from "./geometry.js";

/** The topmost hit region at (x, y): the last one drawn. */
export function hitAt(hits, x, y) {
  for (let i = hits.length - 1; i >= 0; i -= 1) if (hitContains(hits[i], x, y)) return hits[i];
  return null;
}

function position(event, stage) {
  const box = stage.getBoundingClientRect();
  return [event.clientX - box.left, event.clientY - box.top];
}

/**
 * `scroll(dy)` scrolls a tier taller than the stage and says whether it took
 * the gesture; a tier that cannot scroll leaves the page its wheel and keys.
 */
export function bindStage({ stage, canvas, hits, hover, tip, chrome, go, fleet, scroll }) {
  // A scroll moves the board under the pointer: what it hovered has moved
  // away, so the highlight and tooltip go until the pointer moves again.
  const scrolled = (event) => {
    event.preventDefault();
    hover(null);
    chrome.hideTip();
    canvas().style.cursor = "default";
  };
  stage.addEventListener("wheel", (event) => {
    if (!event.ctrlKey && scroll(wheelDelta(event, stage.clientHeight))) scrolled(event);
  }, { passive: false });
  stage.addEventListener("keydown", (event) => {
    if (event.target !== stage || event.altKey || event.ctrlKey || event.metaKey) return;
    const dy = keyDelta(event.key, stage.clientHeight);
    if (dy !== null && scroll(dy)) scrolled(event);
  });
  stage.addEventListener("pointermove", (event) => {
    if (event.target.closest(".depth")) return;
    if (event.target.closest(".board-foot")) {
      // A board's footer band covers the stage under it: nothing there is hovered.
      hover(null);
      chrome.hideTip();
      return;
    }
    const [x, y] = position(event, stage);
    const hit = hitAt(hits(), x, y);
    hover(hit?.id ?? null);
    canvas().style.cursor = hit && ["ship", "crew", "fleet"].includes(hit.kind) ? "pointer" : "default";
    const html = hit && event.pointerType !== "touch" ? tip(hit) : "";
    chrome.showTip(html, x, y, stage.clientWidth, stage.clientHeight);
  });
  stage.addEventListener("pointerleave", () => {
    hover(null);
    chrome.hideTip();
  });
  stage.addEventListener("click", (event) => {
    if (event.target.closest(".depth, .board-foot")) return;
    const hit = hitAt(hits(), ...position(event, stage));
    if (hit?.kind === "fleet") go(fleetTier(hit.fleet));
    else if (hit?.kind === "ship") go({ level: 1, fleet: fleet(), ship: hit.ship, crew: null });
    else if (hit?.kind === "crew") go({ level: 2, fleet: fleet(), ship: hit.ship, crew: hit.crew });
  });
}
