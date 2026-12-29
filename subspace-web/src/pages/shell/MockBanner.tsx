import { DemoBanner } from "./DemoBanner.tsx";
import { aboveTopBar } from "./above-top-bar.ts";

/** The strip above the top bar in the mock builds. */
export function MockBanner() {
  if (import.meta.env.DEMO) return <DemoBanner />;

  return (
    <aside
      aria-label="Mock mode"
      style={aboveTopBar("0.5rem")}
      className="bg-warning px-4 py-2 text-sm text-warning-foreground sm:px-6"
    >
      Mock mode: sample data. Nothing is saved and nothing leaves your browser.
    </aside>
  );
}
