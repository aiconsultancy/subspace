import { ListStatus } from "@/components/patterns/ListStatus.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { canAddChildPage } from "@/integrations/documents/access.ts";
import { useChildDocuments } from "@/integrations/documents/tree.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { revisionSearch } from "@/lib/document-search.ts";

import { ChildPageLink } from "./ChildPageLink.tsx";
import { NewDocumentButton } from "./NewDocumentButton.tsx";
import { pageAddress, useDocumentHome } from "./use-document-home.ts";

import type { ProjectDocument } from "@/integrations/documents/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

export interface ChildPagesProps {
  /** The project that the document was opened in, unless it is read by its ID. */
  readonly projectKey?: string;
  readonly document: ProjectDocument;
  readonly search: DocumentSearch;
}

/** The pages directly below a document, and a way to add one. Without either, nothing shows. */
export function ChildPages({ projectKey, document, search }: ChildPagesProps) {
  const { id, title, childCount } = document;
  const identity = useIdentity();
  const { project } = useDocumentHome(document.home);
  const list = useChildDocuments(id, projectKey, childCount > 0);
  const pages = childCount > 0 ? list.data?.items : undefined;
  const pageSearch = revisionSearch(search);

  // A child page has the same home, and opens there to be written.
  const addIn = canAddChildPage(identity, document, project)
    ? project
    : undefined;

  if (childCount === 0 && addIn === undefined) return null;

  return (
    <Panel
      title="Child pages"
      headingLevel={2}
      count={childCount > 0 ? String(childCount) : undefined}
      action={
        addIn ? (
          <NewDocumentButton
            target={{
              kind: "child",
              project: addIn,
              parent: document,
              search: pageSearch,
            }}
          />
        ) : undefined
      }
    >
      {childCount === 0 ? (
        <p className="text-[13px] text-muted-foreground">No child pages yet.</p>
      ) : (
        <ListStatus
          query={list}
          loaded={pages !== undefined}
          loading="Loading the child pages"
          failed="The child pages did not load."
        />
      )}
      {pages === undefined ? null : (
        <ul
          aria-label={`Child pages of ${title}`}
          className="divide-y divide-line border-t border-line"
        >
          {pages.map((page) => (
            <li key={page.id}>
              <ChildPageLink
                page={page}
                address={pageAddress(page.id, project, projectKey)}
                search={pageSearch}
              />
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
