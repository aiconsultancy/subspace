import { Button } from "@/components/ui/button.tsx";
import { EditIssueDrawer } from "@/pages/issues/components/editor/EditIssueDrawer.tsx";

import type { IssueDetail } from "@/integrations/issues/types.ts";

export interface EditIssueActionProps {
  readonly issue: IssueDetail;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

/** The header's Edit button and the drawer it opens. */
export function EditIssueAction({
  issue,
  open,
  onOpenChange,
}: EditIssueActionProps) {
  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        onClick={() => {
          onOpenChange(true);
        }}
      >
        Edit
      </Button>
      <EditIssueDrawer issue={issue} open={open} onOpenChange={onOpenChange} />
    </>
  );
}
