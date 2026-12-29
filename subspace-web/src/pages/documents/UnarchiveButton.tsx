import { Button } from "@/components/ui/button.tsx";
import { canUnarchive } from "@/integrations/documents/access.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";

import { useDocumentHome } from "./use-document-home.ts";
import { useUnarchivePage } from "./use-unarchive-page.ts";

import type { ProjectDocument } from "@/integrations/documents/types.ts";

export interface UnarchiveButtonProps {
  readonly document: Pick<
    ProjectDocument,
    "id" | "title" | "parentId" | "home" | "archivedAt"
  >;
  /** In a list of documents: quiet, and named after its row. */
  readonly inRow?: boolean;
}

/** Brings an archived document back, for someone who may. */
export function UnarchiveButton({
  document,
  inRow = false,
}: UnarchiveButtonProps) {
  const identity = useIdentity();
  const { project } = useDocumentHome(document.home);
  const { busy, handleUnarchive } = useUnarchivePage();

  if (!canUnarchive(identity, document, project)) return null;

  return (
    <Button
      size="sm"
      variant={inRow ? "ghost" : "default"}
      className="aria-disabled:opacity-50"
      // A button that is off would lose the focus.
      aria-disabled={busy}
      aria-label={inRow ? `Unarchive ${document.title}` : undefined}
      onClick={() => {
        if (!busy) handleUnarchive(document);
      }}
    >
      Unarchive
    </Button>
  );
}
