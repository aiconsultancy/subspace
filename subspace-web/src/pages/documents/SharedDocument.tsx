import { useOnDocumentChange } from "@/integrations/live/hooks.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";

import { useReviewInputs } from "./reviews/review-inputs.ts";
import { DocumentPending } from "./components/DocumentPending.tsx";
import { OpenInProject } from "./OpenInProject.tsx";
import { UnplacedDocument } from "./UnplacedDocument.tsx";
import { missingRevision, parseRevision } from "./document-view.ts";

import type { useDocumentPlace } from "@/integrations/documents/queries.ts";
import type { DocumentPlace } from "@/integrations/documents/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

interface SharedDocumentProps {
  /** Undefined while it loads or once the document is gone. */
  readonly place: Extract<DocumentPlace, { kind: "shared" }> | undefined;
  readonly query: ReturnType<typeof useDocumentPlace>;
  readonly search: DocumentSearch;
}

/**
 * A project's or an initiative's document, opened by its ID. It opens in a
 * project, where its revisions and editing are, or here when there is none.
 */
export function SharedDocument({ place, query, search }: SharedDocumentProps) {
  const directory = useProjectDirectory();
  const { edits, note } = useReviewInputs();
  const project = directory.data?.find(({ id }) => id === place?.projectId);

  useOnDocumentChange((id) => {
    if (id === null || id === place?.document.id) void query.refetch();
  });

  // An automatic redirect would discard the edits when a project is linked.
  if (place && ((directory.data && !project) || edits || note?.text))
    return (
      <UnplacedDocument
        document={place.document}
        search={search}
        missing={missingRevision(
          parseRevision(search.revision?.toString()),
          place.document.revisionNumber,
        )}
        refreshFailed={query.isRefetchError}
      />
    );

  const waitingFor = place ? directory : query;

  return (
    <>
      <DocumentPending
        kind="project"
        search={search}
        error={project ? null : waitingFor.error}
        onRetry={() => {
          void query.refetch();
          void directory.refetch();
        }}
      />
      {/* While it is read again, it may turn out to have left this project. */}
      {place && project && !query.isFetching ? (
        <OpenInProject
          projectKey={project.key}
          document={place.document}
          readAt={query.dataUpdatedAt}
        />
      ) : null}
    </>
  );
}
