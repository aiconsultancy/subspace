import { StatusLozenge } from "@/components/patterns/StatusLozenge.tsx";

import { requirementLabel } from "@/pages/documents/document-view.ts";

import type { ReviewRequirement } from "@/integrations/documents/types.ts";

export interface RequiredReviewsProps {
  readonly requirements: readonly ReviewRequirement[];
}

/** One row per required review, marked met or missing. */
export function RequiredReviews({ requirements }: RequiredReviewsProps) {
  if (requirements.length === 0) return null;

  return (
    <ul aria-label="Required reviews" className="mt-3">
      {requirements.map((requirement) => (
        <li
          key={`${requirement.model}:${requirement.reasoning ?? "any"}`}
          className="flex flex-wrap items-center justify-between gap-2 border-t border-line py-2"
        >
          <span className="min-w-0">{requirementLabel(requirement)}</span>
          <span className="ml-auto">
            {requirement.status === "met" ? (
              <StatusLozenge
                kind="issue"
                value="met"
                label="Met"
                tone="success"
              />
            ) : (
              <StatusLozenge
                kind="issue"
                value="missing"
                label="Missing"
                tone="warning"
              />
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}
