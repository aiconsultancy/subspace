/** Calls to the issue endpoints and the lists issue pages choose from. */
import { collectPages } from "@/lib/api/pages.ts";
import type { PageQuery } from "@/lib/api/pages.ts";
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
  IssueDetail,
  IssueGroupsQuery,
  IssueQuery,
  IssueSummary,
  IssueTodo,
  Label,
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
  return fetchIssues(api, { parent: parentKey, includeArchived: "false" });
}

/** An issue's relations after the first page the detail carries, from its cursor. */
export async function fetchRelations(
  api: ApiClient,
  reference: string,
  cursor: string,
) {
  return collectPages(
    async (page) =>
      api.unwrap(
        api.client.GET("/api/v1/issues/{reference}/relations", {
          params: {
            path: { reference },
            query: page,
          },
        }),
      ),
    { cursor, maxPages: 1 },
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
function fileUploadOptions(upload: CheckedFile, onProgress?: UploadProgress) {
  const form = new FormData();

  form.append(
    "file",
    new File([upload.file], upload.file.name, { type: upload.type }),
  );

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
) {
  return api.unwrap(
    api.client.POST("/api/v1/issues/{reference}/attachments", {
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
  onProgress?: UploadProgress,
) {
  return api.unwrap(
    api.client.POST("/api/v1/issues/{reference}/evidence/{evidenceId}/images", {
      ...fileUploadOptions(upload, onProgress),
      params: { path: { reference, evidenceId } },
    }),
  );
}

export async function fetchIssueEvidence(api: ApiClient, reference: string) {
  const { items, more } = await collectPages(async (page) =>
    api.unwrap(
      api.client.GET("/api/v1/issues/{reference}/evidence", {
        params: { path: { reference }, query: page },
      }),
    ),
  );

  return { items, more };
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

export interface Thread {
  readonly root: Comment;
  readonly replies: readonly Comment[];
}

async function commentsPage(
  api: ApiClient,
  reference: string,
  page: PageQuery,
  archived?: "true",
) {
  return api.unwrap(
    api.client.GET("/api/v1/issues/{reference}/comments", {
      params: {
        path: { reference },
        query: archived ? { ...page, archived } : page,
      },
    }),
  );
}

async function repliesPage(
  api: ApiClient,
  reference: string,
  root: string,
  page: PageQuery,
) {
  return api.unwrap(
    api.client.GET("/api/v1/issues/{reference}/comments/{root}/replies", {
      params: { path: { reference, root }, query: page },
    }),
  );
}

export async function fetchArchivedThreads(
  api: ApiClient,
  reference: string,
  cursor?: string,
) {
  const { last } = await collectPages(
    async (page) => commentsPage(api, reference, page, "true"),
    cursor === undefined
      ? { limit: 25, maxPages: 1 }
      : { cursor, limit: 25, maxPages: 1 },
  );

  return last;
}

export async function fetchArchivedReplies(
  api: ApiClient,
  reference: string,
  root: string,
  cursor?: string,
) {
  const { last } = await collectPages(
    async (page) => repliesPage(api, reference, root, page),
    cursor === undefined
      ? { limit: 50, maxPages: 1 }
      : { cursor, limit: 50, maxPages: 1 },
  );

  return last;
}

/** Every comment thread: root comments with their replies, oldest first. */
export async function fetchThreads(
  api: ApiClient,
  reference: string,
): Promise<readonly Thread[]> {
  const { items: roots } = await collectPages(async (page) =>
    commentsPage(api, reference, page),
  );

  const threads = await Promise.all(
    roots
      .filter((comment) => comment.parentCommentId === null)
      .map(async (root) => {
        if (!root.hasReplies) return { root, replies: [] };

        const { items: replies } = await collectPages(async (page) =>
          repliesPage(api, reference, root.id, page),
        );

        return { root, replies };
      }),
  );

  return threads.toSorted((a, b) =>
    a.root.createdAt.localeCompare(b.root.createdAt),
  );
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

export async function setTodoDone(
  api: ApiClient,
  reference: string,
  todo: Pick<IssueTodo, "id" | "version">,
  done: boolean,
) {
  return api.unwrap(
    api.client.PATCH("/api/v1/issues/{reference}/todos/{todoId}", {
      params: { path: { reference, todoId: todo.id } },
      body: { version: todo.version, done },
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

export async function setThreadArchive(
  api: ApiClient,
  reference: string,
  comment: Pick<Comment, "id" | "version">,
  archived: boolean,
) {
  return api.unwrap(
    api.client.PATCH("/api/v1/issues/{reference}/comments/{commentId}", {
      params: { path: { reference, commentId: comment.id } },
      body: { archived, version: comment.version },
    }),
  );
}
