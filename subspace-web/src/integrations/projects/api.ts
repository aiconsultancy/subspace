import { fileUploadOptions } from "@/integrations/issues/api.ts";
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
