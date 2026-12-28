import { cn } from "cn";

import { LabelTag } from "@/components/patterns/LabelTag.tsx";

import type { Label } from "@/integrations/issues/types.ts";

/**
 * The first two labels, then "+N" naming the rest. Narrow rows and touch
 * screens show every label instead. A board's card, which has no row to go
 * by, does so in a narrow window (`byWindow`).
 */
export function RowLabels({
  labels,
  byWindow = false,
}: {
  readonly labels: readonly Label[];
  readonly byWindow?: boolean;
}) {
  const shown = labels.slice(0, 2);
  const rest = labels.slice(2);
  const names = rest.map((label) => label.name).join(", ");

  return (
    <>
      {shown.map((label) => (
        <LabelTag key={label.id} name={label.name} colour={label.color} />
      ))}
      {rest.map((label) => (
        <span
          key={label.id}
          className={cn(
            "hidden max-w-full pointer-coarse:inline-flex",
            byWindow ? "max-[760px]:inline-flex" : "narrow-row:inline-flex",
          )}
        >
          <LabelTag name={label.name} colour={label.color} />
        </span>
      ))}
      {rest.length > 0 ? (
        <span
          title={names}
          className={cn(
            "inline-flex items-center rounded-md border border-line px-1.5 text-xs text-muted-foreground pointer-coarse:hidden",
            byWindow ? "max-[760px]:hidden" : "narrow-row:hidden",
          )}
        >
          +{rest.length}
          <span className="sr-only">{` more labels: ${names}`}</span>
        </span>
      ) : null}
    </>
  );
}
