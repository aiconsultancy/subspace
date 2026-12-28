import { Drawer } from "@/components/patterns/Drawer.tsx";
import { Button } from "@/components/ui/button.tsx";

import { MovePageFields } from "./MovePageFields.tsx";
import { useMovePage } from "./use-move-page.ts";

import type { DocumentListItem } from "@/integrations/documents/types.ts";
import type { PageTreeState } from "./use-page-tree.ts";

interface MovePageDrawerProps {
  readonly tree: PageTreeState;
  readonly page: DocumentListItem;
}

const formId = "move-page-form";

/** Puts a page, and every page below it, under another page or at the top. */
export function MovePageDrawer({ tree, page }: MovePageDrawerProps) {
  const move = useMovePage(tree, page);

  return (
    <Drawer
      open
      title={`Move “${page.title}”`}
      caption={tree.project.name}
      onOpenChange={(next) => {
        if (!next) tree.handleClose();
      }}
      onCloseAutoFocus={tree.handleClosed}
      footer={
        <>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={tree.handleClose}
          >
            Cancel
          </Button>
          <Button type="submit" form={formId} size="sm" disabled={!move.ready}>
            {move.moving ? "Moving…" : "Move page"}
          </Button>
        </>
      }
    >
      <MovePageFields formId={formId} move={move} />
    </Drawer>
  );
}
