/**
 * Issue writes. None retries; each refreshes what it changed. Versioned
 * writes send the version they started from and leave 409s to the caller.
 */
import { useMutation } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { isApiError } from "@/lib/api/errors.ts";

import {
  addIssueEvidence,
  archiveIssue,
  createIssue,
  editComment,
  editIssue,
  editIssueEvidence,
  moveIssueToProject,
  postComment,
  removeAttachment,
  removeIssueEvidence,
  removeIssueEvidenceImage,
  resolveThread,
  restoreAttachment,
  setFollowing,
  setThreadArchive,
  updateTodo,
} from "./api.ts";
import {
  addCachedEvidenceEntry,
  applyEvidenceEdit,
  applyEvidenceMedia,
  evidenceGone,
  refreshIssueEvidence,
  refreshIssueEvidenceAfterWrite,
  removeCachedEvidenceEntry,
} from "./evidence-cache.ts";
import { issueKeys, issueOrderReads } from "./keys.ts";
import { refreshAfterIssueWrite, refreshIssueLists } from "./post-write.ts";
import { useSessionMutation } from "./session-mutation.ts";
import { issueUploadsFor } from "./uploads.ts";

import type { ThreadPage } from "./api.ts";
import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import type {
  AddIssueEvidence,
  Comment,
  CreateIssueBody,
  EditIssueBody,
  EditIssueEvidence,
  EvidenceIssue,
  IssueDetail,
  IssueSummary,
  IssueTodo,
  MoveIssueBody,
  StateSummary,
  TodoChange,
} from "./types.ts";

type EvidenceChange =
  | {
      readonly fields: Readonly<AddIssueEvidence>;
      readonly evidenceId?: never;
    }
  | { readonly fields: EditIssueEvidence; readonly evidenceId: string };

export function useSaveIssueEvidence({ id: key }: EvidenceIssue) {
  const services = useServices();
  const { api, queryClient, sessionResets } = services;

  return useSessionMutation(sessionResets, {
    mutationFn: async (change: EvidenceChange) => {
      if (change.evidenceId !== undefined)
        return editIssueEvidence(api, key, change.evidenceId, change.fields);

      return addIssueEvidence(api, key, change.fields);
    },
    onSuccess: async (entry, change) => {
      if (change.evidenceId === undefined)
        addCachedEvidenceEntry(services, key, entry);
      else applyEvidenceEdit(services, key, entry);

      await refreshIssueEvidenceAfterWrite(services, key);
    },
    onError: async (error) => {
      if (evidenceMissing(error)) await refreshIssueEvidence(queryClient, key);
    },
  });
}

function evidenceMissing(error: unknown) {
  return isApiError(error) && evidenceGone(error);
}

export function useRemoveIssueEvidence({ id: key }: EvidenceIssue) {
  const services = useServices();
  const { api, queryClient, sessionResets } = services;

  return useSessionMutation(sessionResets, {
    mutationFn: async ({
      evidenceId,
      version,
    }: {
      evidenceId: string;
      version: number;
    }) => removeIssueEvidence(api, key, evidenceId, version),
    onSuccess: (_removed, { evidenceId }) => {
      removeCachedEvidenceEntry(services, key, evidenceId);
      issueUploadsFor(services).clearTarget({
        kind: "evidence",
        key,
        evidenceId,
      });
      void refreshIssueEvidenceAfterWrite(services, key);
    },
    onError: (error) => {
      if (isApiError(error, "versionConflict") || evidenceMissing(error))
        void refreshIssueEvidence(queryClient, key);
    },
  });
}

export function useRemoveIssueEvidenceImage(
  { id: key }: EvidenceIssue,
  evidenceId: string,
) {
  const services = useServices();
  const { api, queryClient, sessionResets } = services;

  return useSessionMutation(sessionResets, {
    mutationFn: async ({ mediaId }: { mediaId: string }) =>
      removeIssueEvidenceImage(api, key, evidenceId, mediaId),
    onSuccess: (saved) => {
      applyEvidenceMedia(services, key, evidenceId, {
        media: saved.media,
        mediaRevision: saved.mediaRevision,
      });
      void refreshIssueEvidenceAfterWrite(services, key);
    },
    onError: (error) => {
      if (isApiError(error, "versionConflict") || evidenceMissing(error))
        void refreshIssueEvidence(queryClient, key);
    },
  });
}

export function useCreateIssue() {
  const { api, queryClient, sessionResets } = useServices();

  return useSessionMutation(sessionResets, {
    mutationFn: async (body: CreateIssueBody) => {
      try {
        const issue = await createIssue(api, body);

        return { identifier: issue.identifier, issue };
      } catch (error) {
        const saved = isApiError(error, "savedNotRead")
          ? error.problem?.savedIssue
          : null;

        if (typeof saved !== "string") throw error;

        // Only the answer was lost. The issue's own page reads it.
        return { identifier: saved, issue: undefined };
      }
    },
    onSuccess: async ({ identifier, issue }) => {
      if (issue) queryClient.setQueryData(issueKeys.detail(identifier), issue);

      await refreshAfterIssueWrite(queryClient, [projectOf(identifier)]);
    },
  });
}

const projectOf = (identifier: string) =>
  identifier.slice(0, identifier.indexOf("-"));

/** Shows a saved issue, unless a newer version was read meanwhile. */
function cacheSaved(
  client: QueryClient,
  reference: string,
  saved: IssueDetail,
) {
  client.setQueryData<IssueDetail>(issueKeys.detail(reference), (current) =>
    current && current.version > saved.version ? current : saved,
  );
}

/**
 * Saves an edit. On success the page shows the returned issue, with its
 * first page of relations, and reads its conversation and any further
 * relations again. If only the answer was lost, it reads the issue too.
 */
export function useEditIssue(key: string, pageKey = key) {
  const { api, queryClient, accessResets } = useServices();

  return useSessionMutation(accessResets, {
    mutationFn: async (body: EditIssueBody) => editIssue(api, key, body),
    onSuccess: async (issue: IssueDetail) => {
      for (const reference of new Set([key, pageKey]))
        cacheSaved(queryClient, reference, issue);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: issueKeys.activity(issue.id),
        }),
        queryClient.invalidateQueries({ queryKey: issueKeys.threads(key) }),
        queryClient.invalidateQueries({ queryKey: issueKeys.relations(key) }),
        refreshAfterIssueWrite(queryClient, [issue.projectKey]),
      ]);
    },
    onError: async (error) => {
      if (!isApiError(error, "savedNotRead")) return;

      const shown = queryClient.getQueryData<IssueDetail>(
        issueKeys.detail(pageKey),
      );

      void refreshAfterIssueWrite(queryClient, [projectOf(key)]);

      for (const reference of new Set([key, pageKey, shown?.id ?? key]))
        void queryClient.invalidateQueries({
          queryKey: issueKeys.detail(reference),
        });

      // The next edit needs the saved version, so wait until it was read.
      await queryClient.invalidateQueries(
        { queryKey: issueKeys.detail(pageKey), exact: true },
        { cancelRefetch: false },
      );
    },
  });
}

/** Archives an issue using the version the caller read. */
export function useArchiveIssue(key: string) {
  const { api, queryClient, sessionResets } = useServices();

  return useSessionMutation(sessionResets, {
    mutationFn: async (version: number) => archiveIssue(api, key, version),
    onSuccess: async (issue) => {
      queryClient.setQueryData(issueKeys.detail(key), issue);
      await refreshAfterIssueWrite(queryClient, [issue.projectKey]);
    },
  });
}

/** Moves an issue using the server's preview token. */
export function useMoveIssueToProject(
  source: Pick<IssueDetail, "identifier" | "projectKey">,
) {
  const { api, queryClient, sessionResets } = useServices();

  return useSessionMutation(sessionResets, {
    mutationFn: async (body: MoveIssueBody) =>
      moveIssueToProject(api, source.identifier, body),
    onSuccess: async ({ issue }) => {
      queryClient.setQueryData(issueKeys.detail(issue.identifier), issue);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: issueKeys.detail(source.identifier),
        }),
        // Evidence and activity are keyed by the UUID, which the move keeps: their access and
        // canEdit now follow the destination project.
        refreshIssueEvidence(queryClient, issue.id),
        refreshAfterIssueWrite(queryClient, [
          source.projectKey,
          issue.projectKey,
        ]),
      ]);
    },
  });
}

/**
 * Follows or stops following. The issue shows the answer at once, then
 * reads the issue again, whose `subscription` owns the state.
 */
export function useSetFollowing(key: string) {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async (subscribed: boolean) =>
      setFollowing(api, key, subscribed),
    onSuccess: async ({ subscribed, explicitChoice }) => {
      queryClient.setQueryData<IssueDetail>(issueKeys.detail(key), (issue) =>
        issue === undefined
          ? undefined
          : { ...issue, subscription: { subscribed, explicitChoice } },
      );
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: issueKeys.detail(key),
          exact: true,
        }),
        refreshIssueLists(queryClient),
      ]);
    },
  });
}

interface TodoEdit {
  readonly todo: Pick<IssueTodo, "id" | "version">;
  readonly change: TodoChange;
}

/** Saves a to-do change and refreshes the issue, including after a conflict. */
export function useUpdateTodo(key: string, pageKey: string) {
  const { api, queryClient, accessResets } = useServices();
  const detail = issueKeys.detail(pageKey);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: detail });

    if (key !== pageKey)
      void queryClient.invalidateQueries({ queryKey: issueKeys.detail(key) });
  };

  return useSessionMutation(accessResets, {
    mutationFn: async ({ todo, change }: TodoEdit) =>
      updateTodo(api, key, todo, change),
    onSuccess: (saved) => {
      queryClient.setQueryData<IssueDetail>(detail, (issue) => {
        if (issue === undefined) return issue;

        const todos = issue.todos.map((todo) =>
          todo.id === saved.id && todo.version < saved.version ? saved : todo,
        );

        return {
          ...issue,
          todos,
          todoCounts: {
            total: todos.length,
            done: todos.filter(({ done }) => done).length,
          },
        };
      });
      refresh();
    },
    onError: refresh,
  });
}

export interface NewComment {
  readonly body: string;
  /** The root comment for a reply. */
  readonly parentCommentId: string | null;
}

async function refreshConversation(
  queryClient: QueryClient,
  { id, identifier }: EvidenceIssue,
) {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: issueKeys.threads(identifier) }),
    queryClient.invalidateQueries({ queryKey: issueKeys.activity(id) }),
  ]);
}

export function usePostComment(issue: EvidenceIssue) {
  const key = issue.identifier;
  const { api, queryClient } = useServices();

  return useMutation({
    // Without a network it fails, and gives the text back.
    networkMode: "always",
    mutationFn: async ({ body, parentCommentId }: NewComment) =>
      postComment(api, key, body, parentCommentId),
    onSuccess: async () => refreshConversation(queryClient, issue),
  });
}

export interface CommentEdit {
  readonly comment: Pick<Comment, "id" | "version">;
  readonly body: string;
}

export function useEditComment(issue: EvidenceIssue) {
  const key = issue.identifier;
  const { api, queryClient } = useServices();

  return useMutation({
    networkMode: "always",
    mutationFn: async ({ comment, body }: CommentEdit) =>
      editComment(api, key, comment, body),
    onSuccess: async () => refreshConversation(queryClient, issue),
  });
}

interface ThreadArchive {
  readonly root: Pick<Comment, "id" | "version">;
  readonly archived: boolean;
}

export function useSetThreadArchive(issue: EvidenceIssue) {
  const { api, queryClient, accessResets } = useServices();
  const key = issue.identifier;

  return useSessionMutation(accessResets, {
    mutationFn: async ({ root, archived }: ThreadArchive) =>
      setThreadArchive(api, key, root, archived),
    onSuccess: async (saved, { archived }) => {
      // Remove the moved thread even if the following refresh fails.
      const from = archived
        ? issueKeys.threads(key)
        : issueKeys.archivedThreads(key);

      queryClient.setQueryData<InfiniteData<ThreadPage>>(
        from,
        (data) =>
          data && {
            ...data,
            pages: data.pages.map((page) => ({
              ...page,
              items: page.items.filter(
                ({ root }) =>
                  root.id !== saved.id || root.version > saved.version,
              ),
            })),
          },
      );
      await refreshConversation(queryClient, issue);
    },
    onError: async () => {
      await refreshConversation(queryClient, issue);
    },
  });
}

export interface ThreadResolution {
  readonly comment: Pick<Comment, "id" | "version">;
  readonly resolved: boolean;
}

export function useResolveThread(issue: EvidenceIssue) {
  const key = issue.identifier;
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async ({ comment, resolved }: ThreadResolution) =>
      resolveThread(api, key, comment, resolved),
    onSuccess: async () => refreshConversation(queryClient, issue),
  });
}

/** Removes a file (it can be restored); the files and removed files are read again. */
export function useRemoveAttachment(key: string) {
  const { api, queryClient, sessionResets } = useServices();

  return useSessionMutation(sessionResets, {
    mutationFn: async (id: string) => removeAttachment(api, id),
    onSuccess: async () =>
      queryClient.invalidateQueries({ queryKey: issueKeys.attachments(key) }),
  });
}

/** Puts a removed file back; the files and removed files are read again. */
export function useRestoreAttachment(key: string) {
  const { api, queryClient, sessionResets } = useServices();

  return useSessionMutation(sessionResets, {
    mutationFn: async (id: string) => restoreAttachment(api, key, id),
    onSuccess: async () =>
      queryClient.invalidateQueries({ queryKey: issueKeys.attachments(key) }),
  });
}

export interface StateMove {
  readonly issue: Pick<IssueSummary, "id" | "identifier" | "state" | "version">;
  readonly state: StateSummary;
}

/** Changes one issue in every cached list that shows it. */
function patchListed(
  queryClient: QueryClient,
  id: string,
  patch: (issue: IssueSummary) => IssueSummary,
) {
  queryClient.setQueriesData<readonly IssueSummary[]>(
    { queryKey: issueKeys.lists },
    (rows) => rows?.map((row) => (row.id === id ? patch(row) : row)),
  );
}

/**
 * Moves an issue to another state, sending the version it started from.
 * Every cached list shows the new state at once; a failure puts the old
 * one back (unless a newer version arrived meanwhile) and reads the issue
 * again. A move whose answer was lost was saved all the same, in the
 * version the error names. 409s and refusals are left to the caller.
 */
export function useMoveIssue() {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async ({ issue, state }: StateMove) => {
      try {
        const detail = await editIssue(api, issue.identifier, {
          stateId: state.id,
          version: issue.version,
        });

        const { version, updatedAt } = detail;

        return { detail, moved: { state: detail.state, version, updatedAt } };
      } catch (error) {
        if (isApiError(error, "savedNotRead") && error.currentVersion !== null)
          return { moved: { state, version: error.currentVersion } };

        throw error;
      }
    },
    onMutate: async ({ issue, state }) => {
      await queryClient.cancelQueries({ queryKey: issueKeys.lists });
      patchListed(queryClient, issue.id, (row) =>
        row.version === issue.version ? { ...row, state } : row,
      );
    },
    onSuccess: ({ detail, moved }, { issue }) => {
      if (detail) cacheSaved(queryClient, detail.identifier, detail);

      patchListed(queryClient, issue.id, (row) =>
        row.version < moved.version ? { ...row, ...moved } : row,
      );
    },
    onError: (_error, { issue }) => {
      patchListed(queryClient, issue.id, (row) =>
        row.version === issue.version ? { ...row, state: issue.state } : row,
      );
    },
    onSettled: async (_saved, error, { issue }) =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: issueKeys.detail(issue.identifier),
        }),
        queryClient.invalidateQueries({
          queryKey: issueKeys.activity(issue.id),
        }),
        error
          ? refreshIssueLists(queryClient)
          : refreshAfterIssueWrite(queryClient, [projectOf(issue.identifier)]),
      ]),
  });
}

export type IssueOrderScope = "projectPosition" | "subIssuePosition";

interface Reorder {
  readonly issue: IssueSummary;
  readonly anchor: IssueSummary;
  readonly direction: "up" | "down";
  readonly scope: IssueOrderScope;
}

/** The server owns the ranks. Read both embedded and paged lists again,
 * including after a conflict or a write whose response was lost. */
export function useReorderIssue() {
  const { api, queryClient, accessResets } = useServices();

  const refresh = async ({ issue }: Reorder) => {
    await Promise.all([
      refreshAfterIssueWrite(queryClient, [issue.projectKey]),
      queryClient.invalidateQueries(issueOrderReads),
      queryClient.invalidateQueries({ queryKey: issueKeys.activity(issue.id) }),
    ]);
  };

  return useSessionMutation(accessResets, {
    mutationFn: async ({ issue, anchor, direction, scope }: Reorder) => {
      const position =
        direction === "up" ? { before: anchor.id } : { after: anchor.id };

      return editIssue(api, issue.identifier, {
        version: issue.version,
        [scope]: position,
      });
    },
    onSuccess: async (_saved, move) => refresh(move),
    onError: async (_error, move) => refresh(move),
  });
}
