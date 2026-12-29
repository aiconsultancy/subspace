import { PanelRightClose, PanelRightOpen } from "lucide-react";

import { Button } from "@/components/ui/button.tsx";

import { useDocumentSidebar } from "./use-document-sidebar.ts";

interface DocumentSidebarButtonProps {
  readonly documentId: string;
}

/** Gives the document or editor the whole width, and restores the sidebar on demand. */
export function DocumentSidebarButton({
  documentId,
}: DocumentSidebarButtonProps) {
  const { hidden, setHidden } = useDocumentSidebar(documentId);

  return (
    <Button
      size="sm"
      variant="outline"
      aria-controls="document-sidebar"
      aria-expanded={!hidden}
      onClick={() => {
        setHidden(!hidden);
      }}
    >
      {hidden ? (
        <PanelRightOpen aria-hidden="true" />
      ) : (
        <PanelRightClose aria-hidden="true" />
      )}
      {hidden ? "Show sidebar" : "Hide sidebar"}
    </Button>
  );
}
