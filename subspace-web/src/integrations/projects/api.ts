import { fileUploadOptions } from "@/integrations/issues/api.ts";
import { ApiError } from "@/lib/api/errors.ts";
import { collectPages } from "@/lib/api/pages.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { UploadProgress } from "@/lib/api/progress-fetch.ts";
import type { CheckedFile } from "@/lib/files/attachment-rules.ts";
import type {
  IssueCounts,
  ProjectAttachment,
  ProjectProgress,
} from "./types.ts";

/** One project by key; 404 when it does not exist or is not readable. */
export async function fetchProject(api: ApiClient, projectKey: string) {
  return api.unwrap(
    api.client.GET("/api/v1/projects/{reference}", {
      params: { path: { reference: projectKey } },
    }),
  );
}

/** Done and total from issue counts by state type. */
function progressFrom(groups: IssueCounts): ProjectProgress {
  let done = 0;
  let total = 0;

  for (const group of groups.groups) {
    if (group.stateType === "canceled" || group.stateType === "duplicate")
      continue;

    total += group.count;

    if (group.stateType === "completed") done += group.count;
  }

  return { done, total };
}

/** A project's issue progress, from counts only (no issues are read). */
export async function fetchProgress(
  api: ApiClient,
  projectKey: string,
): Promise<ProjectProgress> {
  const groups = await api.unwrap(
    api.client.GET("/api/v1/issues/groups", {
      params: {
        query: {
          project: projectKey,
          groupBy: "stateType",
          limitPerGroup: "0",
        },
      },
    }),
  );

  return progressFrom(groups);
}

/** Query observers mounted together share a request, while each keeps its
 * own cache entry, retry lifecycle and live invalidations. */
export function progressReader(api: ApiClient) {
  let batch = new Map<string, PromiseWithResolvers<ProjectProgress>>();

  async function flush() {
    const pending = batch;
    batch = new Map();
    const keys = [...pending.keys()];

    try {
      const { items } = await api.unwrap(
        api.client.GET("/api/v1/issues/project-progress", {
          params: { query: { keys } },
        }),
      );

      const byKey = new Map(items.map((item) => [item.key, item]));

      for (const [key, task] of pending) {
        const row = byKey.get(key);

        if (row) task.resolve({ done: row.done, total: row.total });
        else
          task.reject(
            new ApiError({
              kind: "notFound",
              status: 404,
              problem: null,
              correlationId: null,
            }),
          );
      }
    } catch (error) {
      for (const task of pending.values()) task.reject(error);
    }
  }

  return async (key: string) => {
    const existing = batch.get(key);

    if (existing) return existing.promise;
    const task = Promise.withResolvers<ProjectProgress>();
    batch.set(key, task);

    if (batch.size === 1)
      queueMicrotask(() => {
        if (batch.size > 0) void flush();
      });

    if (batch.size === 100) void flush();

    return task.promise;
  };
}

/** A project's own files, newest first. */
export async function fetchProjectAttachments(
  api: ApiClient,
  projectKey: string,
): Promise<readonly ProjectAttachment[]> {
  const { items } = await collectPages(async (page) =>
    api.unwrap(
      api.client.GET("/api/v1/projects/{reference}/attachments", {
        params: { path: { reference: projectKey }, query: page },
      }),
    ),
  );

  return items;
}

/** Sends one file to the project, reporting its progress. */
export async function uploadProjectAttachment(
  api: ApiClient,
  projectKey: string,
  upload: CheckedFile,
  onProgress?: UploadProgress,
  signal?: AbortSignal,
) {
  return api.unwrap(
    api.client.POST("/api/v1/projects/{reference}/attachments", {
      ...(signal && { signal }),
      ...fileUploadOptions(upload, onProgress),
      params: { path: { reference: projectKey } },
    }),
  );
}

/** Deletes a project's file for good; false when it was already gone. */
export async function deleteProjectAttachment(
  api: ApiClient,
  projectKey: string,
  id: string,
) {
  return api.unwrap(
    api.client.DELETE("/api/v1/projects/{reference}/attachments/{attachment}", {
      params: { path: { reference: projectKey, attachment: id } },
    }),
  );
}
