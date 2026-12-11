/**
 * Issue writes. None retries; each refreshes what it changed. Versioned
 * writes send the version they started from and leave 409s to the caller.
 */
import { useMutation } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import {
  createIssue,
  editComment,
  editIssue,
  postComment,
  removeAttachment,
  resolveThread,
  restoreAttachment,
  setFollowing,
  setTodoDone,
  uploadAttachment,
} from "./api.ts";
import { issueKeys } from "./keys.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { UploadProgress } from "@/lib/api/progress-fetch.ts";
import type {
  Comment,
  CreateIssueBody,
  EditIssueBody,
  IssueDetail,
  IssueTodo,
} from "./types.ts";

/** Lists, counts and tracker lists may show the issue: read them again. */
async function refreshLists(queryClient: QueryClient) {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: issueKeys.lists }),
    queryClient.invalidateQueries({ queryKey: issueKeys.counts }),
    queryClient.invalidateQueries({ queryKey: issueKeys.allTrackers }),
  ]);
}

export function useCreateIssue() {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async (body: CreateIssueBody) => createIssue(api, body),
    onSuccess: async (issue) => {
      queryClient.setQueryData(issueKeys.detail(issue.identifier), issue);
      await refreshLists(queryClient);
    },
  });
}

/**
 * Saves an edit. On success the page shows the returned issue, with its
 * first page of relations, and reads its conversation and any further
 * relations again.
 */
export function useEditIssue(key: string) {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async (body: EditIssueBody) => editIssue(api, key, body),
    onSuccess: async (issue: IssueDetail) => {
      queryClient.setQueryData(issueKeys.detail(key), issue);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: issueKeys.activity(key) }),
        queryClient.invalidateQueries({ queryKey: issueKeys.threads(key) }),
        queryClient.invalidateQueries({ queryKey: issueKeys.relations(key) }),
        refreshLists(queryClient),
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
        refreshLists(queryClient),
      ]);
    },
  });
}

export interface TodoToggle {
  readonly todo: Pick<IssueTodo, "id" | "version">;
  readonly done: boolean;
}

/** Ticks or unticks a to-do; either way the issue is read again. */
export function useToggleTodo(key: string) {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async ({ todo, done }: TodoToggle) =>
      setTodoDone(api, key, todo, done),
    onSettled: async () =>
      queryClient.invalidateQueries({ queryKey: issueKeys.detail(key) }),
  });
}

export interface NewComment {
  readonly body: string;
  /** The root comment for a reply. */
  readonly parentCommentId: string | null;
}

async function refreshConversation(queryClient: QueryClient, key: string) {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: issueKeys.threads(key) }),
    queryClient.invalidateQueries({ queryKey: issueKeys.activity(key) }),
  ]);
}

export function usePostComment(key: string) {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async ({ body, parentCommentId }: NewComment) =>
      postComment(api, key, body, parentCommentId),
    onSuccess: async () => refreshConversation(queryClient, key),
  });
}

export interface CommentEdit {
  readonly comment: Pick<Comment, "id" | "version">;
  readonly body: string;
}

export function useEditComment(key: string) {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async ({ comment, body }: CommentEdit) =>
      editComment(api, key, comment, body),
    onSuccess: async () => refreshConversation(queryClient, key),
  });
}

export interface ThreadResolution {
  readonly comment: Pick<Comment, "id" | "version">;
  readonly resolved: boolean;
}

export function useResolveThread(key: string) {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async ({ comment, resolved }: ThreadResolution) =>
      resolveThread(api, key, comment, resolved),
    onSuccess: async () => refreshConversation(queryClient, key),
  });
}

export interface AttachmentUpload {
  readonly file: File;
  /** The type the attachment rules found for the file's name. */
  readonly type: string;
  readonly onProgress: UploadProgress;
}

/**
 * Attaches a file. Several may be in flight at once; each reads the
 * issue's files again when it lands, before its promise settles.
 */
export function useUploadAttachment(key: string) {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async ({ file, type, onProgress }: AttachmentUpload) =>
      uploadAttachment(api, key, { file, type }, onProgress),
    onSuccess: async () =>
      queryClient.invalidateQueries({ queryKey: issueKeys.attachments(key) }),
  });
}

/** Removes a file (it can be restored); the files and removed files are read again. */
export function useRemoveAttachment(key: string) {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async (id: string) => removeAttachment(api, id),
    onSuccess: async () =>
      queryClient.invalidateQueries({ queryKey: issueKeys.attachments(key) }),
  });
}

/** Puts a removed file back; the files and removed files are read again. */
export function useRestoreAttachment(key: string) {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async (id: string) => restoreAttachment(api, key, id),
    onSuccess: async () =>
      queryClient.invalidateQueries({ queryKey: issueKeys.attachments(key) }),
  });
}
