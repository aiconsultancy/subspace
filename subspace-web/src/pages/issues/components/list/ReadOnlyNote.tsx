import { ReadOnlyNotice } from "@/components/patterns/ReadOnlyNotice.tsx";

/**
 * The read-only notice naming what the person can view, comma-separated.
 * The list pages space their parts with a gap, so the notice's own bottom
 * margin is dropped.
 */
export function ReadOnlyNote({ names }: { readonly names: readonly string[] }) {
  return (
    <div className="*:mb-0">
      <ReadOnlyNotice
        initiative={names.length === 0 ? null : names.join(", ")}
      />
    </div>
  );
}
