/** The templates that a new document can start from, and the writes that change them. */
import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";
import { collectPages } from "@/lib/api/pages.ts";

import { documentKeys } from "./keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { NewTemplate, SaveTemplate } from "./types.ts";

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

export type TemplatesQuery = ReturnType<typeof useTemplates>;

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

/** Archives a template or brings it back. The API takes it as done when it already is. */
export function useTemplateArchive(action: "archive" | "unarchive") {
  return useTemplateWrite(async (api, id: string) =>
    api.unwrap(
      api.client.POST(`/api/v1/document-templates/{templateId}/${action}`, {
        params: { path: { templateId: id } },
      }),
    ),
  );
}
