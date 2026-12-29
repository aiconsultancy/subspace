import { useQueryClient } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

import { keepProjectDocument } from "@/integrations/documents/queries.ts";

import type { ProjectDocument } from "@/integrations/documents/types.ts";

const route = getRouteApi("/_shell/documents/$reference");

interface OpenInProjectProps {
  readonly projectKey: string;
  readonly document: ProjectDocument;
  readonly readAt: number;
}

/**
 * Moves on to the document's page in a project, in place of this address and
 * at the same comment, which that page scrolls to by itself. The document goes
 * with it, so that page does not read it again. It renders nothing: show that
 * the document is loading until the page takes over.
 */
export function OpenInProject({
  projectKey,
  document,
  readAt,
}: OpenInProjectProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const search = route.useSearch();

  useEffect(() => {
    keepProjectDocument(queryClient, projectKey, document, readAt);
    void navigate({
      to: "/projects/$projectKey/documents/$documentId",
      params: { projectKey, documentId: document.id },
      search,
      hash: true,
      hashScrollIntoView: false,
      replace: true,
    });
  }, [queryClient, navigate, projectKey, document, readAt, search]);

  return null;
}
