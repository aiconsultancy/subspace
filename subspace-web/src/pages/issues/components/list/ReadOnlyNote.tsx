import { ReadOnlyNotice } from "@/components/patterns/ReadOnlyNotice.tsx";

/** The read-only notice naming what the person can view, comma-separated. */
export function ReadOnlyNote({ names }: { readonly names: readonly string[] }) {
  return (
    <ReadOnlyNotice initiative={names.length === 0 ? null : names.join(", ")} />
  );
}
