// The page's wiring for the Movies and Business boards, kept out of main.js:
// the footer band that holds the tier stack and hints, each tier's scroll
// offset, and what a board remembers between frames. Space has no board, so
// it has no band, never scrolls and remembers nothing here.

import { createBoardScroll } from "./board-scroll.js";
import { boardMemory } from "./scene/index.js";
import { isSpace } from "./universe.js";

/** Space in a board's footer band above the tier stack and hints. */
const FOOT_PAD = 8;

/**
 * `stage` is the stage element and `footer` the elements the band holds (the
 * tier stack and the hints). `universe()`, `selection()` and `busy()` read the
 * page's universe, the tier on show and whether a transition runs;
 * `requestRender()` asks for a frame.
 */
export function createBoardHost({ stage, footer, universe, selection, busy, requestRender }) {
  const scroll = createBoardScroll();
  let memory = boardMemory(universe());
  let foot = 0;

  return {
    /**
     * Measure the footer band on a board: from the top of the highest element
     * it holds to the stage's foot, with room above. It is 0 in Space. The
     * band's height is also the stage's `--board-foot`.
     */
    measure(box = stage.getBoundingClientRect()) {
      const tops = isSpace(universe()) ? [] : footer.map((element) => element.getBoundingClientRect()).filter((rect) => rect.height).map((rect) => rect.top);
      foot = tops.length ? Math.ceil(box.bottom - Math.min(...tops)) + FOOT_PAD : 0;
      stage.style.setProperty("--board-foot", `${foot}px`);
    },
    /** The scene's board fields: the band's height, each tier's scroll within its room, and the board's memory. */
    context: () => ({ foot, scroll: scroll.offset, memory }),
    /**
     * After a frame: note a board tier's room and bring `revealId` into view,
     * drawing again if that scrolled. True when the reveal is settled: always
     * in Space, and on a board once the frame is interactive. During a
     * transition it is not, so the page keeps the request for the board it
     * lands on (and drops it when focus moves on).
     */
    afterFrame(frame, revealId) {
      if (frame.space) return true;
      if (scroll.afterFrame(frame, selection(), revealId)) requestRender();
      return frame.interactive;
    },
    /**
     * The stage's wheel or keys asking to scroll by `dy`. Takes the gesture
     * when the board scrolled, or during a transition over a tier taller
     * than the view; leaves it to the page in Space, on a tier with nothing
     * to scroll and at a tier's top or foot, so the page scrolls on there.
     */
    scrollBy(dy) {
      if (isSpace(universe())) return false;
      if (busy()) return scroll.overflows();
      if (!scroll.by(selection(), dy)) return false;
      requestRender();
      return true;
    },
    /** A new universe: forget every offset and start a new memory. */
    reset() {
      scroll.reset();
      memory = boardMemory(universe());
    },
  };
}
