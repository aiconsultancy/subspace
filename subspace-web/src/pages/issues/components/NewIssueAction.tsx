import { Button } from "@/components/ui/button.tsx";
import { useFocusOnClose } from "@/pages/issues/use-focus-on-close.ts";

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
}

/** The list pages' header action: New issue, and the drawer it opens. */
export function NewIssueAction({
  canCreate,
  open,
  onOpenChange,
  projects,
  projectKey,
}: NewIssueActionProps) {
  const button = useFocusOnClose<HTMLButtonElement>(open);

  if (!canCreate) return null;

  return (
    <>
      <Button
        ref={button}
        size="sm"
        onClick={() => {
          onOpenChange(true);
        }}
      >
        New issue
      </Button>
      <NewIssueDrawer
        open={open}
        onOpenChange={onOpenChange}
        projects={projects}
        projectKey={projectKey}
      />
    </>
  );
}
