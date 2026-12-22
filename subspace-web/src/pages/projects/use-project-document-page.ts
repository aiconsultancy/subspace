import { useQueryClient } from "@tanstack/react-query";

import { documentKeys } from "@/integrations/documents/keys.ts";
import {
  useProjectDocument,
  useProjectRevision,
  useProjectRevisions,
} from "@/integrations/documents/queries.ts";
import { useAssignable } from "@/integrations/people/queries.ts";
import { authorName, parseRevision } from "@/pages/documents/document-view.ts";
import { accessForProject } from "@/integrations/issues/access.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useOnAccessChange } from "@/integrations/live/hooks.ts";
import { unlessGone } from "@/lib/api/errors.ts";
import {
  projectByKey,
  useProjectDirectory,
} from "@/integrations/projects/directory.ts";

/**
 * A project document and the project it belongs to. The project's name
 * and access come from the person's directory of live projects; an
 * archived or unknown project shows by its key only. Project documents do
 * not change on the live stream, so an access change clears the reader.
 */
export function useProjectDocumentPage(
  projectKey: string,
  documentId: string,
  revision: number | string | undefined,
) {
  const queryClient = useQueryClient();
  const identity = useIdentity();
  const document = useProjectDocument(projectKey, documentId);
  // Gone after a 403 or 404, even when an older copy is cached.
  const record = unlessGone(document.data, document.error);
  const requested = parseRevision(revision?.toString());
  const asked = requested.kind === "number" ? requested.number : null;

  const older =
    record !== undefined && asked !== record.revisionNumber ? asked : null;

  const history = useProjectRevisions(
    projectKey,
    documentId,
    record !== undefined,
  );

  const selected = useProjectRevision(projectKey, documentId, older);
  const revisions = unlessGone(history.data, history.error);
  const snapshot = unlessGone(selected.data, selected.error);

  const authors = useAssignable(
    projectKey,
    record !== undefined &&
      ((snapshot !== undefined && snapshot.authorUserId !== null) ||
        revisions?.some((entry) => entry.authorUserId !== null) === true),
  );

  const people = unlessGone(authors.data, authors.error);
  const directory = useProjectDirectory();

  const found = projectByKey(directory.data ?? [], projectKey);
  const project = found?.archived === false ? found : undefined;

  const readOnly =
    project !== undefined &&
    accessForProject(identity, project)?.canEditWork === false;

  const queryKey = documentKeys.projectDocument(projectKey, documentId);

  useOnAccessChange(() => {
    void queryClient.resetQueries({ queryKey });
  });

  return {
    document,
    requested,
    older,
    history,
    selected,
    revisions,
    snapshot,
    author: (id: string | null) => {
      const person = people?.find((item) => item.id === id);

      return person === undefined ? "Author unavailable" : authorName(person);
    },
    /** The document to show: undefined while it loads or once it is gone. */
    record,
    project,
    readOnly,
    handleRetry: () => {
      void queryClient.refetchQueries({ queryKey });
    },
  };
}

export type ProjectDocumentState = ReturnType<typeof useProjectDocumentPage>;
