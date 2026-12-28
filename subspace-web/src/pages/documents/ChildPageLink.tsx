import { Link } from "@tanstack/react-router";

import { documentCaption } from "@/components/content/index.ts";
import { Icon } from "@/components/patterns/Icon.tsx";

import { pageAddress } from "./use-document-path.ts";

import type { DocumentListItem } from "@/integrations/documents/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

interface ChildPageLinkProps {
  readonly projectKey: string | undefined;
  readonly page: DocumentListItem;
  readonly search: DocumentSearch;
}

function childPages(count: number) {
  if (count === 0) return "";

  return count === 1 ? "1 child page · " : `${String(count)} child pages · `;
}

/** A page below the document on screen, with its own number of child pages, type and revision. */
export function ChildPageLink({
  projectKey,
  page,
  search,
}: ChildPageLinkProps) {
  return (
    <Link
      to={pageAddress(page.id, projectKey)}
      search={search}
      className="flex gap-2.5 py-2.5 no-underline hover:bg-pane hover:no-underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
    >
      <Icon
        name="documents"
        size={16}
        className="mt-0.5 shrink-0 text-muted-foreground"
      />
      <span className="flex min-w-0 flex-col">
        <span className="font-semibold wrap-anywhere text-strong">
          {page.title}
        </span>
        <span className="text-sm text-muted-foreground">
          {childPages(page.childCount)}
          {documentCaption({
            typeName: page.documentType?.name ?? null,
            revision: page.revisionNumber,
          })}
        </span>
      </span>
    </Link>
  );
}
