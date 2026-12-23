import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { documentReads } from "@/integrations/documents/read-keys.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";
import { collectPages } from "@/lib/api/pages.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { projectKeys } from "./keys.ts";

import type { ApiErrorKind } from "@/lib/api/errors.ts";
import type { CreateDocumentType, EditDocumentType } from "./types.ts";

const catalogue = projectKeys.documentTypes;

const refreshOn = new Set<ApiErrorKind>([
  "versionConflict",
  "refused",
  "forbidden",
  "notFound",
]);

/** Retired types remain valid references on older documents and approval rules. */
export function useDocumentTypes(enabled = true) {
  const { api } = useServices();

  return useQuery({
    queryKey: catalogue,
    enabled,
    queryFn: async () => {
      const { items, more, last } = await collectPages(async (page) =>
        api.unwrap(
          api.client.GET("/api/v1/project-document-types", {
            params: { query: { ...page, includeRetired: "true" } },
          }),
        ),
      );

      return { items, more, canManage: last.canManage };
    },
  });
}

type Change = CreateDocumentType | { typeId: string; body: EditDocumentType };

export function useDocumentTypeChange() {
  const { api, queryClient, sessionResets } = useServices();

  return useSessionMutation(sessionResets, {
    mutationFn: async (change: Change) =>
      "typeId" in change
        ? api.unwrap(
            api.client.PUT("/api/v1/project-document-types/{typeId}", {
              params: { path: { typeId: change.typeId } },
              body: change.body,
            }),
          )
        : api.unwrap(
            api.client.POST("/api/v1/project-document-types", { body: change }),
          ),
    onSuccess: async () => {
      await Promise.all(
        [catalogue, projectKeys.perProject, documentReads].map(
          async (queryKey) => queryClient.invalidateQueries({ queryKey }),
        ),
      );
    },
    onError: async (error) => {
      if (refreshOn.has(toApiError(error).kind))
        await queryClient.invalidateQueries({ queryKey: catalogue });
    },
  });
}
