/**
 * Class lists the pages share. Panels: `Panel` uses them; a page whose
 * panel is an `article`, a sticky `aside` or carries its own heading ID
 * may put the class straight on its element. Text links: for TanStack
 * Router's `Link` (a wrapping component would spread its typed props).
 */

/** The frame alone, for a panel whose rows and tables pad themselves. */
export const panelFrameClass = "rounded-lg border border-line bg-background";

/** A padded panel. */
export const panelClass = `${panelFrameClass} p-4 sm:p-6`;

/** A panel's heading. */
export const panelHeadingClass = "text-heading font-semibold text-strong";

/** One tab in a row of them: a `ToggleTabs` button, or a link between pages. */
export function tabClass(active: boolean) {
  return `inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-[13px] font-semibold no-underline hover:no-underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring ${
    active
      ? "bg-select text-strong ring-1 ring-line ring-inset"
      : "text-muted-foreground hover:bg-hair hover:text-foreground"
  }`;
}

const focusRing =
  "rounded-sm focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring";

/** A link in running text: the link colour, underlined. */
export const textLinkClass = `${focusRing} text-link underline underline-offset-2 hover:text-link-hover`;

/** A property's value that links somewhere: the accent, underlined on hover. */
export const valueLinkClass = `${focusRing} text-primary underline-offset-2 hover:underline`;

/** A link inside a callout's sentence: the text's own colour, underlined. */
export const inTextLinkClass = `${focusRing} font-semibold text-strong underline underline-offset-2`;

/** A menu that a button opens, and one item in it. */
export const menuClass =
  "z-50 min-w-[8rem] rounded-md border border-line bg-popover p-1 text-[13px] text-popover-foreground shadow-lg";

export const menuItemClass =
  "flex items-center gap-2 rounded-sm px-2 py-1.5 outline-none hover:bg-select data-[highlighted]:bg-select";
