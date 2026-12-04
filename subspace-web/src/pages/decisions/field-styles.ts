/** Classes and helpers for the decisions pages' form controls. */

/** Text inputs and selects. */
export const inputClass =
  "h-8 w-full min-w-0 rounded-md border border-input bg-background px-2.5 text-[13px] text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring disabled:opacity-60 aria-invalid:border-danger";

export const textareaClass =
  "w-full min-w-0 rounded-md border border-input bg-background px-2.5 py-2 text-[13px] leading-relaxed break-words text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring read-only:opacity-80 aria-invalid:border-danger";

export const labelClass = "text-[13px] font-semibold text-strong";

/** A text link in the page's accent. */
export const linkClass =
  "rounded-sm text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring";

/** A link inside a sentence or a callout: underlined, in the text's colour. */
export const inTextLinkClass =
  "rounded-sm font-semibold text-strong underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring";

/** A panel on the decision page: a bordered, padded section. */
export const panelClass =
  "rounded-lg border border-line bg-background p-4 sm:p-6";

/** The space-separated IDs of the parts that exist. */
export function describedBy(...ids: readonly (string | false | null)[]) {
  const present = ids.filter((id): id is string => typeof id === "string");

  return present.length === 0 ? undefined : present.join(" ");
}

/** `aria-invalid` for a field with this error. */
export function invalidWith(error: string | null | undefined) {
  return error === undefined || error === null ? undefined : true;
}
