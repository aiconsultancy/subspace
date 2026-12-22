import { estimateLabel } from "@/pages/issues/choices.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { useEstimatePreview } from "@/integrations/projects/estimates.ts";
import type { Project } from "@/integrations/projects/types.ts";

export function scaleError(error: Error) {
  return writeProblem(toApiError(error), "project");
}

export type Scale = Project["estimateScale"];

export const names = {
  notUsed: "No estimates",
  fibonacci: "Fibonacci (1, 2, 3, 5, 8)",
  exponential: "Exponential (1, 2, 4, 8, 16)",
  linear: "Linear (1, 2, 3, 4, 5)",
  tShirt: "T-shirt sizes (XS to XL)",
} satisfies Record<Scale, string>;

type Preview = NonNullable<ReturnType<typeof useEstimatePreview>["data"]>;

export function describeChanges(preview: Preview, current: Scale) {
  const count = preview.issuesWithEstimate;

  if (count === 0) return "No issues have estimates.";

  const affected =
    count === 1
      ? "One issue has an estimate."
      : `${count} issues have estimates.`;

  if (preview.scale === "notUsed")
    return `${affected} Turning estimates off keeps the saved values.`;

  if (preview.mappings.length === 0)
    return `${affected} No point values will change.`;

  const changes = preview.mappings.map(({ from, to, issues }) => {
    const before = estimateLabel(Number(from), current);
    const after = estimateLabel(Number(to), preview.scale);

    return `${before} → ${after} (${issues} ${issues === 1 ? "issue" : "issues"})`;
  });

  return `${affected} ${changes.join(", ")}.`;
}
