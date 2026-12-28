/** The templates that a new document can start from, and the writes that change them. */
import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { collectPages } from "@/lib/api/pages.ts";

import { documentKeys } from "./keys.ts";
import { useDocumentWrite } from "./writes.ts";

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

const lists = { keys: [documentKeys.allTemplates] };

export function useCreateTemplate() {
  return useDocumentWrite(lists, async (api, body: NewTemplate) =>
    api.unwrap(api.client.POST("/api/v1/document-templates", { body })),
  );
}

export function useSaveTemplate(id: string) {
  return useDocumentWrite(lists, async (api, body: SaveTemplate) =>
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
  return useDocumentWrite(lists, async (api, id: string) =>
    api.unwrap(
      api.client.POST(`/api/v1/document-templates/{templateId}/${action}`, {
        params: { path: { templateId: id } },
      }),
    ),
  );
}
