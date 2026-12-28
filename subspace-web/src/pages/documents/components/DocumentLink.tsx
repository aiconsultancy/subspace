import { Link } from "@tanstack/react-router";

import { useDocumentHome } from "@/pages/documents/use-document-home.ts";

import type { ReactNode } from "react";
import type { DocumentListItem } from "@/integrations/documents/types.ts";

interface DocumentLinkProps {
  readonly document: Pick<DocumentListItem, "home" | "id">;
  readonly className?: string;
  readonly children: ReactNode;
}

/** A document's page: in its home project, or by its ID without one. */
export function DocumentLink({
  document: { home, id: documentId },
  className,
  children,
}: DocumentLinkProps) {
  const { project } = useDocumentHome(home);

  return project === undefined ? (
    <Link
      to="/documents/$reference"
      params={{ reference: documentId }}
      className={className}
    >
      {children}
    </Link>
  ) : (
    <Link
      to="/projects/$projectKey/documents/$documentId"
      params={{ projectKey: project.key, documentId }}
      className={className}
    >
      {children}
    </Link>
  );
}
