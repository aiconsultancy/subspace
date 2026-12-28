/** What the main menu's sections and links share. */
export const railLinkClass =
  "flex items-center gap-2.5 rounded-md px-2 text-foreground no-underline hover:bg-foreground/8 hover:no-underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring";

/** A section's heading: a line between the icons when the menu is collapsed. */
export function railHeadingClass(collapsed: boolean) {
  return collapsed
    ? "mx-2 my-3 h-px shrink-0 overflow-hidden bg-line text-transparent"
    : "mx-2 mt-3.5 mb-1 text-xs font-semibold tracking-[.04em] text-muted-foreground uppercase";
}
