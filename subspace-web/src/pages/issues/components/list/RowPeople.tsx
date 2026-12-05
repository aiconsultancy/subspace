import { OwnerAssignee } from "@/components/patterns/OwnerAssignee.tsx";
import { chipPerson } from "@/pages/issues/components/people.ts";

import type { IssueSummary } from "@/integrations/issues/types.ts";

/** A row's owner-and-assignee lane. */
export function RowPeople({ issue }: { readonly issue: IssueSummary }) {
  return (
    <span className="flex [grid-area:people]">
      <OwnerAssignee
        owner={chipPerson(issue.owner)}
        assignee={chipPerson(issue.assignee)}
      />
    </span>
  );
}
