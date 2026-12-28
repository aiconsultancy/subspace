import { Breadcrumbs } from "@/components/patterns/Breadcrumbs.tsx";
import { revisionSearch } from "@/lib/document-search.ts";

import { pageAddress, useDocumentHome } from "./use-document-home.ts";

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

function documentPath(
  { title, home, path }: ProjectDocument,
  named: NamedHome,
  search: DocumentSearch,
  openedIn?: string,
): readonly Crumb[] {
  return [
    ...startOf(home, named, openedIn),
    ...path.map((page) => ({
      label: page.title,
      to: pageAddress(page.id, named.project, openedIn),
      search: revisionSearch(search),
    })),
    { label: title },
  ];
}

interface DocumentPathProps {
  readonly document: ProjectDocument;
  readonly search: DocumentSearch;
  /** The key of the project it was opened in. */
  readonly openedIn?: string;
}

/** The path above a document's title: its home, each page above it, then the document. */
export function DocumentPath({
  document,
  search,
  openedIn,
}: DocumentPathProps) {
  const named = useDocumentHome(document.home);

  return (
    <Breadcrumbs items={documentPath(document, named, search, openedIn)} />
  );
}
