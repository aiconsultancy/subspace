import { textLinkClass } from "@/components/patterns/classes.ts";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { revisionSearch } from "@/lib/document-search.ts";

import { DateText } from "@/components/patterns/DateText.tsx";

import type { DocumentRevision } from "@/integrations/documents/types.ts";

export interface RevisionRowProps {
  readonly reference: string;
  readonly revision: DocumentRevision;
  /** The revision on screen. */
  readonly current: boolean;
  /** The latest links to the page without `?revision=`. */
  readonly latest: boolean;
}

/** One revision in the list: a link, its author and its date. */
export function RevisionRow({
  reference,
  revision,
  current,
  latest,
}: RevisionRowProps) {
  return (
    <li className="flex flex-wrap items-baseline gap-x-2 border-b border-line py-1.5 last:border-b-0">
      <Link
        to="/documents/$reference"
        params={{ reference }}
        search={(previous) =>
          revisionSearch(previous, latest ? undefined : revision.number)
        }
        activeOptions={{ exact: true }}
        aria-current={current ? "page" : undefined}
        className={cn(textLinkClass, current && "font-semibold")}
      >
        Revision {revision.number}
      </Link>
      <span className="min-w-0 truncate">{revision.author.displayName}</span>
      <span className="ml-auto text-muted-foreground">
        <DateText value={revision.createdAt} />
      </span>
    </li>
  );
}
