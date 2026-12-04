import { Button } from "@/components/ui/button.tsx";
import { EditIssueDrawer } from "@/pages/issues/components/editor/EditIssueDrawer.tsx";
import { useFocusOnClose } from "@/pages/issues/use-focus-on-close.ts";

import type { IssueDetail } from "@/integrations/issues/types.ts";

export interface EditIssueActionProps {
  readonly issue: IssueDetail;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onChangedChange: (changed: boolean) => void;
}

/** The header's Edit button and the drawer it opens. */
export function EditIssueAction({
  issue,
  open,
  onOpenChange,
  onChangedChange,
}: EditIssueActionProps) {
  const button = useFocusOnClose<HTMLButtonElement>(open);

  return (
    <>
      <Button
        ref={button}
        variant="secondary"
        size="sm"
        onClick={() => {
          onOpenChange(true);
        }}
      >
        Edit
      </Button>
      <EditIssueDrawer
        issue={issue}
        open={open}
        onOpenChange={(next) => {
          if (!next) onChangedChange(false);

          onOpenChange(next);
        }}
        onChangedChange={onChangedChange}
      />
    </>
  );
}
