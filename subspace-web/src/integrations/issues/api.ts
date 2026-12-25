/** Calls to the issue endpoints and the lists issue pages choose from. */
import { collectPages } from "@/lib/api/pages.ts";
import { sortByName } from "@/integrations/identity/identity.ts";
import { progressFetch } from "@/lib/api/progress-fetch.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { UploadProgress } from "@/lib/api/progress-fetch.ts";
import type { CheckedFile } from "@/lib/files/attachment-rules.ts";
import type {
  ActivityPage,
  AddIssueEvidence,
  Attachment,
  Comment,
  CreateIssueBody,
  EditIssueBody,
  EditIssueEvidence,
  EvidenceMediaSnapshot,
  IssueDetail,
  IssueEvidence,
  IssueGroupsQuery,
  IssueQuery,
  IssueSummary,
  IssueTodo,
  Label,
  MoveIssueBody,
  Thread,
  TodoChange,
  WorkflowState,
} from "./types.ts";

/** Every row an issue list shows, up to the page cap. */
export async function fetchIssues(api: ApiClient, query: IssueQuery) {
  const { items } = await collectPages(async (page) =>
    api.unwrap(
      api.client.GET("/api/v1/issues", {
        params: { query: { ...query, ...page } },
      }),
    ),
  );

  return items;
}

/** How many issues match, without reading rows. */
export async function countIssues(api: ApiClient, query: IssueQuery) {
  const { limit: _limit, cursor: _cursor, order: _order, ...rest } = query;

  const groupsQuery: IssueGroupsQuery = {
    ...rest,
    groupBy: "stateType",
    limitPerGroup: "0",
  };

  const result = await api.unwrap(
    api.client.GET("/api/v1/issues/groups", {
      params: { query: groupsQuery },
    }),
  );

  return result.groups.reduce((sum, group) => sum + group.count, 0);
}

/** A project's trackers, or every readable tracker when `projectKey` is null. */
export async function fetchTrackers(api: ApiClient, projectKey: string | null) {
  const query: IssueQuery = { type: "tracker" };

  if (projectKey !== null) query.project = projectKey;

  return fetchIssues(api, query);
}

export async function fetchIssue(api: ApiClient, reference: string) {
  return api.unwrap(
    api.client.GET("/api/v1/issues/{reference}", {
      params: { path: { reference } },
    }),
  );
}

/** A tracker's sub-issues beyond the first page the detail carries. */
export async function fetchChildren(
  api: ApiClient,
  parentKey: string,
): Promise<readonly IssueSummary[]> {
  return fetchIssues(api, {
    parent: parentKey,
    includeArchived: "false",
    order: "manual",
  });
}

/** One continuation page after the relations carried in the issue detail. */
export async function fetchRelations(
  api: ApiClient,
  reference: string,
  cursor: string,
  signal: AbortSignal,
) {
  const result = await collectPages(
    async (page) =>
      api.unwrap(
        api.client.GET("/api/v1/issues/{reference}/relations", {
          signal,
          params: {
            path: { reference },
            query: page,
          },
        }),
      ),
    { cursor, maxPages: 1 },
  );

  return result.last;
}

/** Design metadata and managed images are separate from file attachments. */
export async function fetchDesigns(api: ApiClient, reference: string) {
  return collectPages(async (page) =>
    api.unwrap(
      api.client.GET("/api/v1/issues/{reference}/documents", {
        params: {
          path: { reference },
          query: { ...page, type: "design", includeArchived: "true" },
        },
      }),
    ),
  );
}

export async function fetchIssueImages(api: ApiClient, reference: string) {
  return collectPages(async (page) =>
    api.unwrap(
      api.client.GET("/api/v1/issues/{reference}/images", {
        params: { path: { reference }, query: page },
      }),
    ),
  );
}

export async function fetchAttachments(
  api: ApiClient,
  reference: string,
): Promise<readonly Attachment[]> {
  const { items } = await collectPages(async (page) =>
    api.unwrap(
      api.client.GET("/api/v1/issues/{reference}/attachments", {
        params: {
          path: { reference },
          query: page,
        },
      }),
    ),
  );

  return items;
}

/** The files removed from an issue, which may be restored. */
export async function fetchRemovedAttachments(
  api: ApiClient,
  reference: string,
): Promise<readonly Attachment[]> {
  const { items } = await collectPages(async (page) =>
    api.unwrap(
      api.client.GET("/api/v1/issues/{reference}/attachments/removed", {
        params: { path: { reference }, query: page },
      }),
    ),
  );

  return items;
}

/** Multipart upload options with the media type the API expects for the name. */
export function fileUploadOptions(
  upload: CheckedFile,
  onProgress?: UploadProgress,
  idempotencyKey?: string,
) {
  const form = new FormData();

  form.append(
    "file",
    new File([upload.file], upload.file.name, { type: upload.type }),
  );

  if (idempotencyKey !== undefined)
    form.append("idempotencyKey", idempotencyKey);

  // The schema types the file part as a string; the form carries the file.
  return {
    body: { file: upload.file.name },
    bodySerializer: () => form,
    fetch: progressFetch(onProgress),
  };
}

export async function uploadAttachment(
  api: ApiClient,
  reference: string,
  upload: CheckedFile,
  onProgress?: UploadProgress,
  signal?: AbortSignal,
) {
  return api.unwrap(
    api.client.POST("/api/v1/issues/{reference}/attachments", {
      ...(signal && { signal }),
      ...fileUploadOptions(upload, onProgress),
      params: { path: { reference } },
    }),
  );
}

export async function uploadIssueEvidenceImage(
  api: ApiClient,
  reference: string,
  evidenceId: string,
  upload: CheckedFile,
  onProgress: UploadProgress,
  idempotencyKey: string,
): Promise<EvidenceMediaSnapshot> {
  const { media, mediaRevision } = await api.unwrap(
    api.client.POST("/api/v1/issues/{reference}/evidence/{evidenceId}/images", {
      ...fileUploadOptions(upload, onProgress, idempotencyKey),
      params: { path: { reference, evidenceId } },
    }),
  );

  return { media, mediaRevision };
}

export async function fetchIssueEvidence(
  api: ApiClient,
  reference: string,
): Promise<{ items: readonly IssueEvidence[]; more: boolean }> {
  const { items, more } = await collectPages(async (page) =>
    api.unwrap(
      api.client.GET("/api/v1/issues/{reference}/evidence", {
        params: { path: { reference }, query: page },
      }),
    ),
  );

  return { items, more };
}

export async function fetchIssueEvidenceEntry(
  api: ApiClient,
  reference: string,
  evidenceId: string,
): Promise<IssueEvidence> {
  return api.unwrap(
    api.client.GET("/api/v1/issues/{reference}/evidence/{evidenceId}", {
      params: { path: { reference, evidenceId } },
    }),
  );
}

export async function fetchIssuePullRequests(
  api: ApiClient,
  reference: string,
) {
  const { items } = await collectPages(async (page) =>
    api.unwrap(
      api.client.GET("/api/v1/issues/{reference}/pull-requests", {
        params: { path: { reference }, query: page },
      }),
    ),
  );

  return items;
}

export async function addIssueEvidence(
  api: ApiClient,
  reference: string,
  body: AddIssueEvidence,
) {
  return api.unwrap(
    api.client.POST("/api/v1/issues/{reference}/evidence", {
      params: { path: { reference } },
      body,
    }),
  );
}

export async function editIssueEvidence(
  api: ApiClient,
  reference: string,
  evidenceId: string,
  body: EditIssueEvidence,
) {
  return api.unwrap(
    api.client.PATCH("/api/v1/issues/{reference}/evidence/{evidenceId}", {
      params: { path: { reference, evidenceId } },
      body,
    }),
  );
}

export async function removeIssueEvidence(
  api: ApiClient,
  reference: string,
  evidenceId: string,
  version: number,
) {
  return api.unwrap(
    api.client.POST("/api/v1/issues/{reference}/evidence/{evidenceId}/remove", {
      params: { path: { reference, evidenceId } },
      body: { version },
    }),
  );
}

export async function removeIssueEvidenceImage(
  api: ApiClient,
  reference: string,
  evidenceId: string,
  mediaId: string,
) {
  return api.unwrap(
    api.client.POST(
      "/api/v1/issues/{reference}/evidence/{evidenceId}/images/{mediaId}/remove",
      {
        params: { path: { reference, evidenceId, mediaId } },
      },
    ),
  );
}

/** Removes a file from its issue; it can be restored. */
export async function removeAttachment(api: ApiClient, id: string) {
  return api.unwrap(
    api.client.POST("/api/v1/issues/attachments/{id}/remove", {
      params: { path: { id } },
    }),
  );
}

/** Puts a removed file back on its issue. */
export async function restoreAttachment(
  api: ApiClient,
  reference: string,
  id: string,
) {
  return api.unwrap(
    api.client.POST("/api/v1/issues/{reference}/attachments/{id}/restore", {
      params: { path: { reference, id } },
    }),
  );
}

/** The latest page of activity, and whether older entries exist. */
export async function fetchActivity(
  api: ApiClient,
  reference: string,
): Promise<ActivityPage> {
  return api.unwrap(
    api.client.GET("/api/v1/issues/{reference}/activity", {
      params: { path: { reference }, query: { limit: "100" } },
    }),
  );
}

export type { Thread } from "./types.ts";

export type ThreadPage = Awaited<ReturnType<typeof fetchThreads>>;

/** Maximum simultaneous reply-thread requests in flight per issue. */
export const MAX_THREAD_REPLY_CONCURRENCY = 4;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T, signal: AbortSignal) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];

  const results: R[] = Array.from({ length: items.length });
  const controller = new AbortController();

  const state: { nextIndex: number; failure: { error: unknown } | null } = {
    nextIndex: 0,
    failure: null,
  };

  async function worker(): Promise<void> {
    if (state.failure !== null) return;

    const current = state.nextIndex;

    if (current >= items.length) return;

    state.nextIndex += 1;

    const item = items[current];

    if (item !== undefined) {
      try {
        results[current] = await mapper(item, controller.signal);
      } catch (error) {
        state.failure ??= { error };
        controller.abort();

        return;
      }
    }

    await worker();
  }

  const workers = Math.min(limit, items.length);

  await Promise.all(Array.from({ length: workers }, async () => worker()));

  if (state.failure !== null) throw state.failure.error;

  return results;
}

export async function fetchReplies(
  api: ApiClient,
  reference: string,
  root: string,
  signal: AbortSignal,
  cursor: string | null = null,
) {
  const { items, last } = await collectPages(
    async (page) => {
      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      return api.unwrap(
        api.client.GET("/api/v1/issues/{reference}/comments/{root}/replies", {
          params: {
            path: { reference, root },
            query: page,
          },
          signal,
        }),
      );
    },
    cursor === null ? {} : { cursor },
  );

  return { replies: items, nextReplyCursor: last.nextCursor };
}

/** A bounded batch of root comments and their replies, oldest first. */
export async function fetchThreads(
  api: ApiClient,
  reference: string,
  archived = false,
  cursor: string | null = null,
) {
  const { items: roots, last } = await collectPages(
    async (page) =>
      api.unwrap(
        api.client.GET("/api/v1/issues/{reference}/comments", {
          params: {
            path: { reference },
            query: archived ? { ...page, archived: "true" } : page,
          },
        }),
      ),
    cursor === null ? {} : { cursor },
  );

  const rootComments = roots.filter(
    (comment) => comment.parentCommentId === null,
  );

  const threads = await mapWithConcurrency(
    rootComments,
    MAX_THREAD_REPLY_CONCURRENCY,
    async (root, signal): Promise<Thread> => ({
      root,
      ...(root.hasReplies
        ? await fetchReplies(api, reference, root.id, signal)
        : { replies: [], nextReplyCursor: null }),
    }),
  );

  return {
    items: threads.toSorted((a, b) =>
      a.root.createdAt.localeCompare(b.root.createdAt),
    ),
    nextCursor: last.nextCursor,
  };
}

export async function setFollowing(
  api: ApiClient,
  reference: string,
  subscribed: boolean,
) {
  return api.unwrap(
    api.client.PUT("/api/v1/issues/{reference}/subscription", {
      params: { path: { reference } },
      body: { subscribed },
    }),
  );
}

/** A project's workflow states. */
export async function fetchWorkflow(
  api: ApiClient,
  projectKey: string,
): Promise<readonly WorkflowState[]> {
  const { items } = await collectPages(async (page) =>
    api.unwrap(
      api.client.GET("/api/v1/projects/{reference}/workflow-states", {
        params: {
          path: { reference: projectKey },
          query: page,
        },
      }),
    ),
  );

  return items;
}

/** The label catalogue: active labels, by name. */
export async function fetchLabels(api: ApiClient): Promise<readonly Label[]> {
  const { items } = await collectPages(async (page) =>
    api.unwrap(
      api.client.GET("/api/v1/labels", {
        params: {
          query: page,
        },
      }),
    ),
  );

  return sortByName(items.filter((label) => label.state === "active"));
}

export async function createIssue(api: ApiClient, body: CreateIssueBody) {
  return api.unwrap(api.client.POST("/api/v1/issues", { body }));
}

export async function editIssue(
  api: ApiClient,
  reference: string,
  body: EditIssueBody,
): Promise<IssueDetail> {
  return api.unwrap(
    api.client.PATCH("/api/v1/issues/{reference}", {
      params: { path: { reference } },
      body,
    }),
  );
}

export async function archiveIssue(
  api: ApiClient,
  reference: string,
  version: number,
) {
  return api.unwrap(
    api.client.POST("/api/v1/issues/{reference}/archive", {
      params: { path: { reference } },
      body: { version },
    }),
  );
}

export async function moveIssueToProject(
  api: ApiClient,
  reference: string,
  body: MoveIssueBody,
) {
  return api.unwrap(
    api.client.POST("/api/v1/issues/{reference}/move", {
      params: { path: { reference } },
      body,
    }),
  );
}

export async function updateTodo(
  api: ApiClient,
  reference: string,
  todo: Pick<IssueTodo, "id" | "version">,
  change: TodoChange,
) {
  return api.unwrap(
    api.client.PATCH("/api/v1/issues/{reference}/todos/{todoId}", {
      params: { path: { reference, todoId: todo.id } },
      body: { ...change, version: todo.version },
    }),
  );
}

export async function postComment(
  api: ApiClient,
  reference: string,
  body: string,
  parentCommentId: string | null,
) {
  return api.unwrap(
    api.client.POST("/api/v1/issues/{reference}/comments", {
      params: { path: { reference } },
      body: { body, parentCommentId },
    }),
  );
}

export async function editComment(
  api: ApiClient,
  reference: string,
  comment: Pick<Comment, "id" | "version">,
  body: string,
) {
  return api.unwrap(
    api.client.PUT("/api/v1/issues/{reference}/comments/{commentId}", {
      params: { path: { reference, commentId: comment.id } },
      body: { body, version: comment.version },
    }),
  );
}

export async function setThreadArchive(
  api: ApiClient,
  reference: string,
  root: Pick<Comment, "id" | "version">,
  archived: boolean,
) {
  return api.unwrap(
    api.client.PATCH("/api/v1/issues/{reference}/comments/{commentId}", {
      params: { path: { reference, commentId: root.id } },
      body: { archived, version: root.version },
    }),
  );
}

export async function resolveThread(
  api: ApiClient,
  reference: string,
  comment: Pick<Comment, "id" | "version">,
  resolved: boolean,
) {
  return api.unwrap(
    api.client.PUT(
      "/api/v1/issues/{reference}/comments/{commentId}/resolution",
      {
        params: { path: { reference, commentId: comment.id } },
        body: { resolved, version: comment.version },
      },
    ),
  );
}
