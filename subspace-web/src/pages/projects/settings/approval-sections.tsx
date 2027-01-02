import { ApprovalSettings } from "./approvals/ApprovalSettings.tsx";
import { ReviewSettings } from "./reviews/ReviewSettings.tsx";

import type { Project } from "@/integrations/projects/types.ts";

/** Who approves a project's documents, and who reviews its code. */
export function approvalSections(project: Project, editable: boolean) {
  return [
    {
      id: "approvals",
      label: "Approvals",
      panel: <ApprovalSettings project={project} editable={editable} />,
    },
    {
      id: "reviews",
      label: "Reviews",
      panel: <ReviewSettings project={project} editable={editable} />,
    },
  ];
}
