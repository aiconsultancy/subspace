import { useMutation } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { projectKeys } from "@/integrations/projects/keys.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { writeDraft } from "./api.ts";
import { documentKeys } from "./keys.ts";
import { draftDenied } from "./queries.ts";

import type { DraftTarget, DraftWrite } from "./types.ts";

export function useDraftWrite(path: DraftTarget) {
  const { api, queryClient } = useServices();
  const queryKey = documentKeys.draft(path);

  const refresh = () => {
    const keys =
      path.kind === "issue"
        ? [
            documentKeys.issueDocuments,
            issueKeys.details,
            documentKeys.catalogue(path.project),
          ]
        : [
            projectKeys.perProject,
            documentKeys.favourites,
            documentKeys.sharedReview(path.documentId),
          ];

    for (const key of keys)
      void queryClient.invalidateQueries({ queryKey: key });
  };

  return useMutation({
    gcTime: 0,
    networkMode: "always",
    mutationFn: async (write: DraftWrite) => writeDraft(api, path, write),
    onMutate: () => queryClient.getQueryState(queryKey)?.data,
    onError: (error, _write, previous) => {
      const current = queryClient.getQueryCache().find({ queryKey });

      if (draftDenied(error) && current && current.state.data === previous) {
        void queryClient.cancelQueries({ queryKey });
        current.setState({ data: undefined, dataUpdatedAt: 0 });
      }

      // A refusal can mean that the document was archived.
      if (toApiError(error).status !== 409 && !draftDenied(error)) return;

      if (path.kind === "project")
        void queryClient.invalidateQueries({ queryKey });

      refresh();
    },
    onSuccess: (state, write, previous) => {
      // A late response must never recreate private data after an access reset.
      // An editor that is still open asks for the draft again.
      const current = queryClient.getQueryCache().find({ queryKey });

      if (
        previous !== undefined &&
        current?.state.data === previous &&
        current.getObserversCount() > 0
      ) {
        void queryClient.cancelQueries({ queryKey });
        queryClient.setQueryData(queryKey, state);
      } else void queryClient.invalidateQueries({ queryKey });

      if (write.action === "publish") refresh();
    },
  });
}
