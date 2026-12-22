import { Button } from "@/components/ui/button.tsx";

import { NewIssueDrawer } from "./editor/NewIssueDrawer.tsx";

import type { Project } from "@/integrations/projects/types.ts";

export interface NewIssueActionProps {
  /** Shows the button; without it the drawer can't open either. */
  readonly canCreate: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The projects the person can create issues in. */
  readonly projects: readonly Project[];
  /** The project to preselect. */
  readonly projectKey: string | null;
  /** The state a new issue starts in, else the project's default. */
  readonly stateId?: string | undefined;
  /** Create a tracker with its type fixed in the drawer. */
  readonly tracker?: boolean;
}

/** The list pages' header action: New issue, and the drawer it opens. */
export function NewIssueAction({
  canCreate,
  open,
  onOpenChange,
  projects,
  projectKey,
  stateId,
  tracker,
}: NewIssueActionProps) {
  if (!canCreate) return null;

  return (
    <>
      <Button
        size="sm"
        onClick={() => {
          onOpenChange(true);
        }}
      >
        {tracker ? "New tracker" : "New issue"}
      </Button>
      <NewIssueDrawer
        open={open}
        onOpenChange={onOpenChange}
        projects={projects}
        projectKey={projectKey}
        stateId={stateId}
        tracker={tracker}
      />
    </>
  );
}
