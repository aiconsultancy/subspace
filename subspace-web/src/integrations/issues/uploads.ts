/**
 * The files being sent to issues in this session, by issue key. They live
 * outside any one component, so files chosen in the New issue form keep
 * going, and show with their progress, on the new issue's page. A failed
 * file keeps the API's error, and whether a second try may get past it.
 * They last until the page is reloaded or the session ends: an access
 * change, which the API announces to the whole organisation, keeps them.
 */
import { useSyncExternalStore } from "react";

import { useServices } from "@/app/services-context.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { uploadAttachment } from "./api.ts";
import { issueKeys } from "./keys.ts";

import type { Services } from "@/app/services.ts";
import type { ApiError, ApiErrorKind } from "@/lib/api/errors.ts";
import type { CheckedFile } from "@/lib/files/attachment-rules.ts";

export type IssueUpload = {
  readonly id: number;
  readonly name: string;
  readonly size: number;
} & (
  | {
      readonly state: "sending";
      /** 0 to 100. */
      readonly percent: number;
    }
  | {
      readonly state: "failed";
      readonly error: ApiError;
      /** Sending it again may work (no answer, or the API failed). */
      readonly canRetry: boolean;
    }
);

export interface IssueUploads {
  readonly subscribe: (listener: () => void) => () => void;
  /** The issue's files being sent, or failed; the same list until it changes. */
  readonly entries: (key: string) => readonly IssueUpload[];
  /** Sends files the attachment rules take. */
  readonly send: (key: string, files: readonly CheckedFile[]) => void;
  /** Sends a failed file again. */
  readonly retry: (key: string, id: number) => void;
  /** Takes a failed file off the list. */
  readonly dismiss: (key: string, id: number) => void;
}

let lastId = 0;

/** A new id for a file on its way to an issue, unique in the page. */
export function nextUploadId() {
  lastId += 1;

  return lastId;
}

const none: readonly IssueUpload[] = [];

/** Failures a second try may get past. */
const retryable: ReadonlySet<ApiErrorKind> = new Set([
  "network",
  "server",
  "unavailable",
  "unknown",
]);

function sending(file: CheckedFile, id: number, percent = 0): IssueUpload {
  return {
    id,
    name: file.file.name,
    size: file.file.size,
    state: "sending",
    percent,
  };
}

function createIssueUploads(services: Services) {
  let lists: ReadonlyMap<string, readonly IssueUpload[]> = new Map();
  const listeners = new Set<() => void>();
  // The files of the entries being sent or failed, to send again.
  const files = new Map<number, CheckedFile>();

  const update = (
    key: string,
    change: (list: readonly IssueUpload[]) => readonly IssueUpload[],
  ) => {
    const next = new Map(lists);
    const list = change(next.get(key) ?? none);

    if (list.length === 0) next.delete(key);
    else next.set(key, list);

    lists = next;

    for (const listener of listeners) listener();
  };

  const replace = (key: string, id: number, entry: IssueUpload) => {
    update(key, (list) => list.map((each) => (each.id === id ? entry : each)));
  };

  const dismiss = (key: string, id: number) => {
    files.delete(id);
    update(key, (list) => list.filter((entry) => entry.id !== id));
  };

  const transmit = async (key: string, id: number, file: CheckedFile) => {
    try {
      await uploadAttachment(services.api, key, file, (sent, total) => {
        replace(key, id, sending(file, id, Math.round((sent / total) * 100)));
      });
      // The file leaves the list once the issue's files show it.
      await services.queryClient.invalidateQueries({
        queryKey: issueKeys.attachments(key),
      });
      dismiss(key, id);
    } catch (error_) {
      const error = toApiError(error_);

      replace(key, id, {
        id,
        name: file.file.name,
        size: file.file.size,
        state: "failed",
        error,
        canRetry: retryable.has(error.kind),
      });
    }
  };

  const uploads: IssueUploads = {
    subscribe: (listener) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    entries: (key) => lists.get(key) ?? none,
    send: (key, checked) => {
      const started = checked.map((file) => ({
        file,
        entry: sending(file, nextUploadId()),
      }));

      update(key, (list) => [...list, ...started.map(({ entry }) => entry)]);

      for (const { file, entry } of started) {
        files.set(entry.id, file);
        void transmit(key, entry.id, file);
      }
    },
    retry: (key, id) => {
      const file = files.get(id);

      if (file === undefined) return;

      replace(key, id, sending(file, id));
      void transmit(key, id, file);
    },
    dismiss,
  };

  return {
    uploads,
    clear: () => {
      files.clear();
      lists = new Map();

      for (const listener of listeners) listener();
    },
  };
}

const sessions = new WeakMap<Services, IssueUploads>();

/** The uploads for these services, forgotten when the session ends. */
export function issueUploadsFor(services: Services): IssueUploads {
  const existing = sessions.get(services);

  if (existing !== undefined) return existing;

  const { uploads, clear } = createIssueUploads(services);

  sessions.set(services, uploads);
  services.sessionResets.register(clear);

  return uploads;
}

/** The session's uploads, to send files to an issue not on screen yet. */
export function useIssueUploads() {
  return issueUploadsFor(useServices());
}

/** One issue's files being sent, or failed, re-rendering as they change. */
export function useIssueUploadList(key: string) {
  const uploads = useIssueUploads();
  const read = () => uploads.entries(key);

  return {
    uploads,
    entries: useSyncExternalStore(uploads.subscribe, read, read),
  };
}
