/** The strip above the top bar in the mock build. */
export function MockBanner() {
  return (
    <aside
      aria-label="Mock mode"
      className="bg-warning px-4 py-2 text-sm text-warning-foreground sm:px-6"
    >
      Mock mode: sample data. Nothing is saved and nothing leaves your browser.
    </aside>
  );
}
