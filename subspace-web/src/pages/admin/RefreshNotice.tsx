/** A quiet line when a refresh failed: the page keeps what it showed. */
export function RefreshNotice({ failed }: { readonly failed: boolean }) {
  return (
    <output className="block text-xs text-muted-foreground empty:hidden">
      {failed
        ? "Showing the last list read: the latest could not be read. It will try again."
        : ""}
    </output>
  );
}
