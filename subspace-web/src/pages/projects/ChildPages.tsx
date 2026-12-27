import { useState } from "react";

import { Icon } from "@/components/patterns/Icon.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { Button } from "@/components/ui/button.tsx";
import { revisionSearch } from "@/lib/document-search.ts";
import { ChildRows } from "@/pages/document-catalogue/ChildRows.tsx";
import { NewDocumentDrawer } from "@/pages/document-catalogue/NewDocumentDrawer.tsx";

import { ChildPageLink } from "./ChildPageLink.tsx";
import { useDocumentRights } from "./use-document-rights.ts";

import type { DocumentSearch } from "@/lib/document-search.ts";
import type { ProjectDocumentState } from "./use-project-document-page.ts";

interface ChildPagesProps {
  readonly projectKey: string;
  /** The project on screen, unless it is archived. */
  readonly project: ProjectDocumentState["project"];
  readonly document: NonNullable<ProjectDocumentState["record"]>;
  readonly search: DocumentSearch;
}

/** The pages directly below a document, and a way to add one. Without either, nothing shows. */
export function ChildPages({
  projectKey,
  project,
  document,
  search,
}: ChildPagesProps) {
  const [adding, setAdding] = useState(false);
  const { mayAddChild } = useDocumentRights(document);
  const addIn = mayAddChild ? project : undefined;
  const { childCount } = document;
  const pageSearch = revisionSearch(search);

  if (childCount === 0 && addIn === undefined) return null;

  return (
    <Panel
      title="Child pages"
      headingLevel={2}
      count={childCount > 0 ? String(childCount) : undefined}
      action={
        addIn ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setAdding(true);
            }}
          >
            <Icon name="plus" />
            New child page
          </Button>
        ) : undefined
      }
    >
      {childCount === 0 ? (
        <p className="text-[13px] text-muted-foreground">No child pages yet.</p>
      ) : (
        <ChildRows projectKey={projectKey} parent={document}>
          {(pages) =>
            pages.map((page) => (
              <li key={page.id}>
                <ChildPageLink
                  projectKey={projectKey}
                  page={page}
                  search={pageSearch}
                />
              </li>
            ))
          }
        </ChildRows>
      )}
      {adding && addIn ? (
        <NewDocumentDrawer
          project={addIn}
          parent={document}
          search={pageSearch}
          onClose={() => {
            setAdding(false);
          }}
        />
      ) : null}
    </Panel>
  );
}
