import { NewDocumentDrawer } from "@/pages/documents/NewDocumentDrawer.tsx";

import { ArchivePageDialog } from "./ArchivePageDialog.tsx";
import { MovePageDrawer } from "./MovePageDrawer.tsx";

import type { PageAction, PageTreeState } from "./use-page-tree.ts";

/** The dialog for what the person asked to do with a page. */
export function PageDialog({
  tree,
  action: { kind, page },
}: {
  readonly tree: PageTreeState;
  readonly action: PageAction;
}) {
  switch (kind) {
    case "create": {
      return (
        <NewDocumentDrawer
          target={{
            kind: "child",
            project: tree.project,
            parent: page,
            search: tree.search,
          }}
          onClose={tree.handleClose}
          onCloseAutoFocus={tree.handleClosed}
        />
      );
    }

    case "move": {
      return <MovePageDrawer tree={tree} page={page} />;
    }

    case "archive": {
      return <ArchivePageDialog tree={tree} page={page} />;
    }
  }
}
