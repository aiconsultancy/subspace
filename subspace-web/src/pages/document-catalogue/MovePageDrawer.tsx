import { Drawer } from "@/components/patterns/Drawer.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { Button } from "@/components/ui/button.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import { MovePageFields } from "./MovePageFields.tsx";
import { useMovePage } from "./use-move-page.ts";

import type { DocumentListItem } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

interface MovePageDrawerProps {
  readonly page: DocumentListItem;
  readonly project: Project;
  readonly onClose: () => void;
  readonly onDone: (announcement: string) => void;
  readonly onCloseAutoFocus: (event: Event) => void;
}

const formId = "move-page-form";

/** Puts a page, and every page below it, under another page or at the top. */
export function MovePageDrawer({
  page,
  project,
  onClose,
  onDone,
  onCloseAutoFocus,
}: MovePageDrawerProps) {
  const move = useMovePage(page, project, onDone);
  const { tree } = move;

  return (
    <Drawer
      open
      title={`Move “${page.title}”`}
      caption={project.name}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      onCloseAutoFocus={onCloseAutoFocus}
      footer={
        <>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form={formId} size="sm" disabled={!move.ready}>
            {move.moving ? "Moving…" : "Move page"}
          </Button>
        </>
      }
    >
      {tree.isPending ? (
        <Skeleton variant="block" height={64} label="Loading the pages" />
      ) : null}
      {tree.data === undefined && tree.isError ? (
        <ProblemState
          level={3}
          error={toApiError(tree.error)}
          what="list of pages"
          onRetry={() => {
            void tree.refetch();
          }}
        />
      ) : null}
      {tree.data === undefined ? null : (
        <MovePageFields formId={formId} move={move} />
      )}
    </Drawer>
  );
}
