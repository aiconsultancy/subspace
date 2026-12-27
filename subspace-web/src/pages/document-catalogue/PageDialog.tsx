import { ArchivePageDialog } from "./ArchivePageDialog.tsx";
import { MovePageDrawer } from "./MovePageDrawer.tsx";
import { NewDocumentDrawer } from "./NewDocumentDrawer.tsx";

import type { PageAction, PageTreeState } from "./use-page-tree.ts";

interface PageDialogProps {
  readonly tree: PageTreeState;
  readonly action: PageAction;
}

/** The dialog for what the person asked to do with a page. */
export function PageDialog({ tree, action }: PageDialogProps) {
  const { project, search, handleClose, handleDone } = tree;
  const { kind, page } = action;

  const handleClosed = (event: Event) => {
    tree.handleClosed(event, page);
  };

  switch (kind) {
    case "create": {
      return (
        <NewDocumentDrawer
          project={project}
          parent={page}
          search={search}
          onClose={handleClose}
          onCloseAutoFocus={handleClosed}
        />
      );
    }

    case "move": {
      return (
        <MovePageDrawer
          project={project}
          page={page}
          onClose={handleClose}
          onDone={handleDone}
          onCloseAutoFocus={handleClosed}
        />
      );
    }

    case "archive": {
      return (
        <ArchivePageDialog
          project={project}
          page={page}
          onClose={handleClose}
          onDone={handleDone}
          onCloseAutoFocus={handleClosed}
        />
      );
    }
  }
}
