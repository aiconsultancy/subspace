import { IndentGlyph } from "@/pages/issues/components/IndentGlyph.tsx";

import type { ParentRef } from "@/integrations/issues/tree.ts";

/** A sub-issue listed without its parent names the parent. */
export function ParentMarker({ parent }: { readonly parent: ParentRef }) {
  return (
    <span
      title={`Sub-issue of ${parent.identifier}: ${parent.title}`}
      className="inline-flex items-center gap-1 text-xs text-muted-foreground"
    >
      <IndentGlyph size={12} />
      <span className="sr-only">Sub-issue of </span>
      {parent.identifier}
    </span>
  );
}
