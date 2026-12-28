/**
 * Loads the letters beyond basic Latin. `main.tsx` must not await it: the
 * pages' files import from the entry, so they would wait for the fonts too.
 */
export async function loadAllFonts() {
  try {
    await import("@/styles/all-fonts.css");
  } catch {
    // Those letters still show, in one of the reader's own fonts.
  }
}
