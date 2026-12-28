/** The templates that a new document can start from, and the writes that change them. */
import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";
import { collectPages } from "@/lib/api/pages.ts";

import { documentKeys } from "./keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type {
  DocumentTemplateSummary,
  NewTemplate,
  SaveTemplate,
} from "./types.ts";

/**
 * The templates that a project offers: its own and the organisation's. For
 * null they are the organisation's and those of every project. The archived
 * ones that the person may bring back come with them.
 */
export function useTemplates(projectId: string | null) {
  const { api } = useServices();

  return useQuery({
    queryKey: documentKeys.templates(projectId),
    queryFn: async ({ signal }) => {
      const { items, more, last } = await collectPages(async (page) =>
        api.unwrap(
          api.client.GET("/api/v1/document-templates", {
            params: {
              query: {
                ...page,
                includeArchived: "true",
                ...(projectId !== null && {
                  homeKind: "project",
                  homeId: projectId,
                }),
              },
            },
            signal,
          }),
        ),
      );

      return {
        project: items.filter(({ home }) => home.kind === "project"),
        organisation: items.filter(({ home }) => home.kind === "organisation"),
        more,
        canManage: last.canManage,
      };
    },
  });
}

/** One template with its text, as it is now: an older copy is not edited. */
export function useTemplate(id: string) {
  const { api } = useServices();

  return useQuery({
    queryKey: documentKeys.template(id),
    queryFn: async ({ signal }) =>
      api.unwrap(
        api.client.GET("/api/v1/document-templates/{templateId}", {
          params: { path: { templateId: id } },
          signal,
        }),
      ),
    gcTime: 0,
    staleTime: 0,
  });
}

/** After a write that failed too: a refusal means that the lists are out of date. */
function useTemplateWrite<Data, Variables>(
  write: (api: ApiClient, variables: Variables) => Promise<Data>,
) {
  const { api, queryClient, sessionResets } = useServices();

  const refresh = async () =>
    queryClient.invalidateQueries({ queryKey: documentKeys.allTemplates });

  return useSessionMutation(sessionResets, {
    networkMode: "always",
    mutationFn: async (variables: Variables) => write(api, variables),
    onSuccess: refresh,
    onError: () => {
      void refresh();
    },
  });
}

export function useCreateTemplate() {
  return useTemplateWrite(async (api, body: NewTemplate) =>
    api.unwrap(api.client.POST("/api/v1/document-templates", { body })),
  );
}

export function useSaveTemplate(id: string) {
  return useTemplateWrite(async (api, body: SaveTemplate) =>
    api.unwrap(
      api.client.PUT("/api/v1/document-templates/{templateId}", {
        params: { path: { templateId: id } },
        body,
      }),
    ),
  );
}

/** Archives an active template, or brings an archived one back. */
export function useArchiveTemplate() {
  return useTemplateWrite(
    async (
      api,
      { id, archivedAt }: Pick<DocumentTemplateSummary, "id" | "archivedAt">,
    ) =>
      api.unwrap(
        api.client.POST(
          archivedAt === null
            ? "/api/v1/document-templates/{templateId}/archive"
            : "/api/v1/document-templates/{templateId}/unarchive",
          { params: { path: { templateId: id } } },
        ),
      ),
  );
}
