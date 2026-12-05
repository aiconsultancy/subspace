/** The one wording for a failed refresh of a view that is on screen. */
const refreshFailedText =
  "Showing what was last read: the latest could not be read. It will try again.";

/**
 * A quiet line when a refresh failed: the page keeps what it showed. The
 * `output` stays in the page, so the line is announced when it appears.
 */
export function RefreshNotice({ failed }: { readonly failed: boolean }) {
  return (
    <output className="block text-xs text-muted-foreground empty:hidden">
      {failed ? refreshFailedText : ""}
    </output>
  );
}
