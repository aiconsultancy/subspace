import { Button } from "@/components/ui/button.tsx";
import { canUnarchive } from "@/integrations/documents/access.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";

import { useDocumentHome } from "./use-document-home.ts";
import { useUnarchivePage } from "./use-unarchive-page.ts";

import type { ProjectDocument } from "@/integrations/documents/types.ts";

/** Brings an archived document back, for someone who may. */
export function UnarchiveButton({
  document,
}: {
  readonly document: ProjectDocument;
}) {
  const identity = useIdentity();
  const { project } = useDocumentHome(document.home);
  const { busy, handleUnarchive } = useUnarchivePage();

  if (!canUnarchive(identity, document, project)) return null;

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
