import { Button } from "@/components/ui/button.tsx";
import { useUnarchivePage } from "@/pages/document-catalogue/use-unarchive-page.ts";

import { useDocumentRights } from "./use-document-rights.ts";

import type { ProjectDocument } from "@/integrations/documents/types.ts";

/** Brings an archived document back, for someone who may. */
export function UnarchiveButton({
  document,
}: {
  readonly document: ProjectDocument;
}) {
  const { mayUnarchive } = useDocumentRights(document);
  const { busy, handleUnarchive } = useUnarchivePage();

  if (!mayUnarchive) return null;

  return (
    <Button
      size="sm"
      disabled={busy}
      onClick={() => {
        handleUnarchive(document);
      }}
    >
      Unarchive
    </Button>
  );
}
