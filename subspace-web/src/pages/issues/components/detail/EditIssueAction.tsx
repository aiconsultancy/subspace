import { Button } from "@/components/ui/button.tsx";
import { EditIssueDrawer } from "@/pages/issues/components/editor/EditIssueDrawer.tsx";

import { addIds } from "./use-moving-focus.ts";

import type { IssueDetail } from "@/integrations/issues/types.ts";

export interface EditIssueActionProps {
  readonly issue: IssueDetail;
  readonly issueKey: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The field the drawer opens on. */
  readonly first: "title" | "description";
}

/** Focuses the description, or "Add description" while there is still none. */
function focusDescription(event: Event) {
  event.preventDefault();
  document.querySelector<HTMLElement>(`#${addIds.description}`)?.focus();
}

/** The header's Edit button and the drawer it opens. */
export function EditIssueAction({
  issue,
  issueKey,
  open,
  onOpenChange,
  first,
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
      <EditIssueDrawer
        issue={issue}
        pageKey={issueKey}
        open={open}
        onOpenChange={onOpenChange}
        first={first}
        onCloseAutoFocus={
          first === "description" ? focusDescription : undefined
        }
      />
    </>
  );
}
