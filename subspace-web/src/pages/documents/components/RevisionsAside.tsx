import {
  panelClass,
  panelHeadingClass,
} from "@/components/patterns/classes.ts";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { unlessGone } from "@/lib/api/errors.ts";

import { DocumentIssueLink } from "./DocumentIssueLink.tsx";
import { RevisionRow } from "./RevisionRow.tsx";

import type { DocumentIssue } from "@/integrations/documents/types.ts";
import type { DocumentPageState } from "@/pages/documents/use-document-page.ts";

export interface RevisionsAsideProps {
  readonly reference: string;
  readonly shown: number;
  readonly latest: number;
  readonly revisions: DocumentPageState["revisions"];
  readonly issue: DocumentIssue | undefined;
}

/** Every revision, newest first, and the issue the document is on. */
export function RevisionsAside({
  reference,
  shown,
  latest,
  revisions,
  issue,
}: RevisionsAsideProps) {
  const entries = unlessGone(revisions.data, revisions.error);

  return (
    <aside
      aria-label="Revisions"
      className={`${panelClass} min-[981px]:sticky min-[981px]:top-4`}
    >
      <h3 className={panelHeadingClass}>Revisions</h3>
      {entries === undefined ? (
        revisions.isError ? (
          <p className="mt-2 text-[13px] text-muted-foreground">
            The revision list did not load.
          </p>
        ) : (
          <div className="mt-2">
            <Skeleton count={3} label="Loading the revisions" />
          </div>
        )
      ) : (
        <ol className="mt-2 list-none text-[13px]">
          {entries.map((revision) => (
            <RevisionRow
              key={revision.number}
              reference={reference}
              revision={revision}
              current={revision.number === shown}
              latest={revision.number === latest}
            />
          ))}
        </ol>
      )}
      {issue === undefined ? null : (
        <>
          <h3 className={`${panelHeadingClass} mt-5`}>On</h3>
          <DocumentIssueLink issue={issue} />
        </>
      )}
    </aside>
  );
}
