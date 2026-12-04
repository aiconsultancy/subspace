/** Calls to the issue endpoints and the lists issue pages choose from. */
import type { ApiClient } from "@/lib/api/client.ts";
import type {
  ActivityPage,
  Attachment,
  Comment,
  CreateIssueBody,
  DecisionDetail,
  EditIssueBody,
  IssueDetail,
  IssueGroupsQuery,
  IssueQuery,
  IssueRelation,
  IssueSummary,
  IssueTodo,
  Label,
  Milestone,
  Person,
  UserChoice,
  WorkflowState,
} from "./types.ts";

interface Page<Item> {
  readonly items: readonly Item[];
  readonly nextCursor: string | null;
}

/**
 * Reads pages until the last or `maxPages`, whichever comes first. Pages
 * follow each other: each needs the cursor of the one before.
 */
async function collect<Item>(
  read: (cursor: string | undefined) => Promise<Page<Item>>,
  maxPages: number,
  cursor?: string,
  found: readonly Item[] = [],
): Promise<{ readonly items: readonly Item[]; readonly more: boolean }> {
  if (maxPages === 0) return { items: found, more: true };

  const result = await read(cursor);
  const items = [...found, ...result.items];

  return result.nextCursor === null
    ? { items, more: false }
    : collect(read, maxPages - 1, result.nextCursor, items);
}

const allPages = 50;

/** One page of a list holds at most this many rows. */
const listPageSize = 200;

/** Lists read at most this many pages. */
const maxListPages = 5;

/** The paging part of a list query: the cursor only after the first page. */
function pageQuery(limit: string, cursor: string | undefined) {
  const query: { limit: string; cursor?: string } = { limit };

  if (cursor !== undefined) query.cursor = cursor;

  return query;
}

/** Every row an issue list shows, up to five pages of 200. */
export async function fetchIssues(api: ApiClient, query: IssueQuery) {
  const { items } = await collect(
    async (cursor) =>
      api.unwrap(
        api.client.GET("/api/v1/issues", {
          params: {
            query: {
              ...query,
              ...pageQuery(String(listPageSize), cursor),
            },
          },
        }),
      ),
    maxListPages,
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

export async function fetchRelations(api: ApiClient, reference: string) {
  return collect<IssueRelation>(
    async (cursor) =>
      api.unwrap(
        api.client.GET("/api/v1/issues/{reference}/relations", {
          params: {
            path: { reference },
            query: pageQuery("200", cursor),
          },
        }),
      ),
    1,
  );
}

export async function fetchAttachments(
  api: ApiClient,
  reference: string,
): Promise<readonly Attachment[]> {
  const { items } = await collect(
    async (cursor) =>
      api.unwrap(
        api.client.GET("/api/v1/issues/{reference}/attachments", {
          params: {
            path: { reference },
            query: pageQuery("200", cursor),
          },
        }),
      ),
    allPages,
  );

  return items;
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

async function fetchReplies(api: ApiClient, reference: string, root: string) {
  const { items } = await collect<Comment>(
    async (cursor) =>
      api.unwrap(
        api.client.GET("/api/v1/issues/{reference}/comments/{root}/replies", {
          params: {
            path: { reference, root },
            query: pageQuery("200", cursor),
          },
        }),
      ),
    allPages,
  );

  return items;
}

/** Every comment thread: root comments with their replies, oldest first. */
export async function fetchThreads(
  api: ApiClient,
  reference: string,
): Promise<readonly Thread[]> {
  const { items: roots } = await collect<Comment>(
    async (cursor) =>
      api.unwrap(
        api.client.GET("/api/v1/issues/{reference}/comments", {
          params: {
            path: { reference },
            query: pageQuery("200", cursor),
          },
        }),
      ),
    allPages,
  );

  const threads = await Promise.all(
    roots
      .filter((comment) => comment.parentCommentId === null)
      .map(async (root) => ({
        root,
        replies: root.hasReplies
          ? await fetchReplies(api, reference, root.id)
          : [],
      })),
  );

  return threads.toSorted((a, b) =>
    a.root.createdAt.localeCompare(b.root.createdAt),
  );
}

/** Whether `userId` follows the issue, read from its subscribers. */
export async function fetchFollowing(
  api: ApiClient,
  reference: string,
  userId: string,
) {
  const { items } = await collect<Person>(
    async (cursor) =>
      api.unwrap(
        api.client.GET("/api/v1/issues/{reference}/subscribers", {
          params: {
            path: { reference },
            query: pageQuery("200", cursor),
          },
        }),
      ),
    allPages,
  );

  return items.some((person) => person.userId === userId);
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
  const { items } = await collect(
    async (cursor) =>
      api.unwrap(
        api.client.GET("/api/v1/projects/{reference}/workflow-states", {
          params: {
            path: { reference: projectKey },
            query: pageQuery("200", cursor),
          },
        }),
      ),
    allPages,
  );

  return items;
}

/** The label catalogue: active labels, by name. */
export async function fetchLabels(api: ApiClient): Promise<readonly Label[]> {
  const { items } = await collect(
    async (cursor) =>
      api.unwrap(
        api.client.GET("/api/v1/labels", {
          params: {
            query: pageQuery("200", cursor),
          },
        }),
      ),
    allPages,
  );

  return items
    .filter((label) => label.state === "active")
    .toSorted((a, b) => a.name.localeCompare(b.name, "en-GB"));
}

/** People who can be assigned in a project. */
export async function fetchAssignable(
  api: ApiClient,
  projectKey: string,
): Promise<readonly UserChoice[]> {
  const { items } = await collect(
    async (cursor) =>
      api.unwrap(
        api.client.GET("/api/v1/users", {
          params: {
            query: {
              project: projectKey,
              ...pageQuery("200", cursor),
            },
          },
        }),
      ),
    allPages,
  );

  return items;
}

export async function fetchMilestones(
  api: ApiClient,
  projectKey: string,
): Promise<readonly Milestone[]> {
  const { items } = await collect(
    async (cursor) =>
      api.unwrap(
        api.client.GET("/api/v1/projects/{reference}/milestones", {
          params: {
            path: { reference: projectKey },
            query: pageQuery("200", cursor),
          },
        }),
      ),
    allPages,
  );

  return items;
}

/** A decision's key, to name it in an activity line. */
export async function fetchDecisionKey(api: ApiClient, id: string) {
  const decision: DecisionDetail = await api.unwrap(
    api.client.GET("/api/v1/decisions/{id}", { params: { path: { id } } }),
  );

  return decision.identifier;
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
