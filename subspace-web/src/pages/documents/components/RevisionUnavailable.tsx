import { panelClass, textLinkClass } from "@/components/patterns/classes.ts";
import { Link } from "@tanstack/react-router";
import { revisionSearch } from "@/lib/document-search.ts";

import { revisionCount } from "@/pages/documents/document-view.ts";

export interface RevisionUnavailableProps {
  /** What `?revision=` asked for, as given. */
  readonly asked: string;
  readonly reference: string;
  readonly latest: number;
}

/** `?revision=` names no revision of this document: say so and point at the latest. */
export function RevisionUnavailable({
  asked,
  reference,
  latest,
}: RevisionUnavailableProps) {
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- `output` may not hold a heading.
    <div role="status" className={panelClass}>
      <h2 className="text-heading font-semibold text-strong">
        Revision {asked} isn’t available
      </h2>
      <p className="mt-1 text-muted-foreground">
        {revisionCount(reference, latest)}{" "}
        <Link
          to="/documents/$reference"
          params={{ reference }}
          search={(previous) => revisionSearch(previous)}
          activeOptions={{ exact: true }}
          className={textLinkClass}
        >
          Read revision {latest}, the latest
        </Link>
        .
      </p>
    </div>
  );
}
