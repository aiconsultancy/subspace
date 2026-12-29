import { Link } from "@tanstack/react-router";

import { panelClass, textLinkClass } from "@/components/patterns/classes.ts";
import { revisionSearch } from "@/lib/document-search.ts";
import { revisionCount } from "@/pages/documents/document-view.ts";

import type { IssueDocument } from "@/integrations/documents/types.ts";

export interface RevisionUnavailableProps {
  /** What `?revision=` asked for, as given. */
  readonly asked: string;
  /** The document's key or ID, as the address has it. */
  readonly reference: string;
  readonly document: IssueDocument;
}

/** `?revision=` names no revision of this document: say so and point at the latest. */
export function RevisionUnavailable({
  asked,
  reference,
  document,
}: RevisionUnavailableProps) {
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- `output` may not hold a heading.
    <div role="status" className={panelClass}>
      <h2 className="text-heading font-semibold wrap-anywhere text-strong">
        Revision {asked} isn’t available
      </h2>
      <p className="mt-1 text-muted-foreground">
        {revisionCount(document.reference, document.revision)}{" "}
        <Link
          to="/documents/$reference"
          params={{ reference }}
          search={(previous) => revisionSearch(previous)}
          activeOptions={{ exact: true }}
          className={textLinkClass}
        >
          Read revision {document.revision}, the latest
        </Link>
        .
      </p>
    </div>
  );
}
