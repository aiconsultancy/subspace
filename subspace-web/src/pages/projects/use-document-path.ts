import { revisionSearch } from "@/lib/document-search.ts";
import { useDocumentHome } from "@/pages/documents/use-document-home.ts";

import type { Crumb } from "@/components/patterns/Breadcrumbs.tsx";
import type { ProjectDocument } from "@/integrations/documents/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

type NamedHome = ReturnType<typeof useDocumentHome>;

/** Where a document's path starts: at its home, or without one at the project it was opened in. */
function startOf(
  home: ProjectDocument["home"],
  { project, label }: NamedHome,
  openedIn: string | undefined,
): readonly Crumb[] {
  const name = label ?? openedIn;

  if (name === undefined) return [];

  if (home?.kind === "initiative")
    return [{ label: name, to: "/projects", search: { initiative: home.id } }];

  // A home project that the person can't open is only named.
  const key = home === null ? openedIn : project?.key;

  return [
    { label: name, ...(key !== undefined && { to: `/projects/${key}` }) },
  ];
}

export function documentPath(
  { title, home, path }: ProjectDocument,
  named: NamedHome,
  search: DocumentSearch,
  openedIn?: string,
): readonly Crumb[] {
  const key = named.project?.key ?? openedIn;
  const pages = key === undefined ? "/documents" : `/projects/${key}/documents`;

  return [
    ...startOf(home, named, openedIn),
    ...path.map((page) => ({
      label: page.title,
      to: `${pages}/${page.id}`,
      search: revisionSearch(search),
    })),
    { label: title },
  ];
}

/**
 * The path above a document's title: its home, each page above it, then the
 * document. The pages open in the document's project, else in the one it was
 * opened in, or by their ID when it is read without a project.
 */
export function useDocumentPath(
  document: ProjectDocument,
  search: DocumentSearch,
  openedIn?: string,
) {
  return documentPath(
    document,
    useDocumentHome(document.home),
    search,
    openedIn,
  );
}
