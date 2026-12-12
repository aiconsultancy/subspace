/**
 * Issue writes. None retries; each refreshes what it changed. Versioned
 * writes send the version they started from and leave 409s to the caller.
 */
import { useMutation } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { isApiError } from "@/lib/api/errors.ts";

import {
  addIssueEvidence,
  createIssue,
  editComment,
  editIssue,
  editIssueEvidence,
  postComment,
  removeAttachment,
  removeIssueEvidence,
  removeIssueEvidenceImage,
  resolveThread,
  restoreAttachment,
  setFollowing,
  setThreadArchive,
  setTodoDone,
} from "./api.ts";
import {
  addCachedEvidenceEntry,
  issueEvidenceQuery,
  refreshIssueEvidence,
  removeCachedEvidenceEntry,
  removeCachedEvidenceImage,
  updateIssueEvidence,
} from "./evidence-cache.ts";
import { issueKeys } from "./keys.ts";
import { useSessionMutation } from "./session-mutation.ts";
import { issueUploadsFor } from "./uploads.ts";

import type { QueryClient } from "@tanstack/react-query";
import type {
  AddIssueEvidence,
  Comment,
  CreateIssueBody,
  EditIssueBody,
  EditIssueEvidence,
  IssueDetail,
  IssueSummary,
  IssueTodo,
  StateSummary,
} from "./types.ts";

type EvidenceChange =
  | { readonly fields: AddIssueEvidence; readonly evidenceId?: never }
  | { readonly fields: EditIssueEvidence; readonly evidenceId: string };

export function useSaveIssueEvidence(key: string) {
  const services = useServices();
  const { api, queryClient, sessionResets } = services;

  return useSessionMutation(sessionResets, {
    onMutate: ({ evidenceId }: EvidenceChange) =>
      evidenceId === undefined
        ? undefined
        : queryClient
            .getQueryData(issueEvidenceQuery(services, key).queryKey)
            ?.items.find(({ id }) => id === evidenceId)?.media,
    mutationFn: async (change: EvidenceChange) =>
      change.evidenceId === undefined
        ? addIssueEvidence(api, key, change.fields)
        : editIssueEvidence(api, key, change.evidenceId, change.fields),
    onSuccess: async (entry, change, previousMedia) => {
      if (change.evidenceId === undefined)
        addCachedEvidenceEntry(services, key, entry);
      else
        updateIssueEvidence(services, key, (entries) =>
          entries.map((current) => {
            if (current.id !== entry.id || current.version > entry.version)
              return current;

            // Keep any screenshots that changed in the cache while the edit was in flight.
            return current.media === previousMedia
              ? entry
              : { ...entry, media: current.media };
          }),
        );

      await refreshIssueEvidence(queryClient, key);
    },
    onError: async (error) => {
      if (isApiError(error, "notFound"))
        await refreshIssueEvidence(queryClient, key);
    },
  });
}

export function useRemoveIssueEvidence(key: string) {
  const services = useServices();
  const { api, queryClient, sessionResets } = services;

  return useSessionMutation(sessionResets, {
    mutationFn: async ({
      evidenceId,
      version,
    }: {
      evidenceId: string;
      version: number;
      onRemoved: () => void;
    }) => removeIssueEvidence(api, key, evidenceId, version),
    onSuccess: (_removed, { evidenceId, onRemoved }) => {
      onRemoved();
      removeCachedEvidenceEntry(services, key, evidenceId);
      issueUploadsFor(services).clearTarget({
        kind: "evidence",
        key,
        evidenceId,
      });
      void refreshIssueEvidence(queryClient, key);
    },
    onError: (error) => {
      if (isApiError(error, "versionConflict") || isApiError(error, "notFound"))
        void refreshIssueEvidence(queryClient, key);
    },
  });
}

export function useRemoveIssueEvidenceImage(key: string, evidenceId: string) {
  const services = useServices();
  const { api, queryClient, sessionResets } = services;

  return useSessionMutation(sessionResets, {
    mutationFn: async ({
      mediaId,
    }: {
      mediaId: string;
      onRemoved: () => void;
    }) => removeIssueEvidenceImage(api, key, evidenceId, mediaId),
    onSuccess: (_saved, { mediaId, onRemoved }) => {
      onRemoved();
      removeCachedEvidenceImage(services, key, evidenceId, mediaId);
      void refreshIssueEvidence(queryClient, key);
    },
    onError: (error) => {
      if (isApiError(error, "versionConflict") || isApiError(error, "notFound"))
        void refreshIssueEvidence(queryClient, key);
    },
  });
}

/** Lists, counts and tracker lists may show the issue: read them again. */
async function refreshLists(queryClient: QueryClient) {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: issueKeys.lists }),
    queryClient.invalidateQueries({ queryKey: issueKeys.counts }),
    queryClient.invalidateQueries({ queryKey: issueKeys.allTrackers }),
  ]);
}

export function useCreateIssue() {
  const { api, queryClient, sessionResets } = useServices();

  return useSessionMutation(sessionResets, {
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

interface ThreadArchive {
  readonly comment: Pick<Comment, "id" | "version">;
  readonly archived: boolean;
}

export function useSetThreadArchive(key: string) {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async ({ comment, archived }: ThreadArchive) =>
      setThreadArchive(api, key, comment, archived),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: issueKeys.detail(key) }),
        queryClient.invalidateQueries({ queryKey: issueKeys.lists }),
      ]);
    },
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
 * again. 409s and refusals are left to the caller.
 */
export function useMoveIssue() {
  const { api, queryClient } = useServices();

  return useMutation({
    mutationFn: async ({ issue, state }: StateMove) =>
      editIssue(api, issue.identifier, {
        stateId: state.id,
        version: issue.version,
      }),
    onMutate: async ({ issue, state }) => {
      await queryClient.cancelQueries({ queryKey: issueKeys.lists });
      patchListed(queryClient, issue.id, (row) =>
        row.version === issue.version ? { ...row, state } : row,
      );
    },
    onSuccess: (saved: IssueDetail) => {
      queryClient.setQueryData(issueKeys.detail(saved.identifier), saved);
      patchListed(queryClient, saved.id, (row) =>
        row.version < saved.version
          ? {
              ...row,
              state: saved.state,
              version: saved.version,
              updatedAt: saved.updatedAt,
            }
          : row,
      );
    },
    onError: (_error, { issue }) => {
      patchListed(queryClient, issue.id, (row) =>
        row.version === issue.version ? { ...row, state: issue.state } : row,
      );
    },
    onSettled: async (_saved, _error, { issue }) =>
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: issueKeys.detail(issue.identifier),
        }),
        refreshLists(queryClient),
      ]),
  });
}
