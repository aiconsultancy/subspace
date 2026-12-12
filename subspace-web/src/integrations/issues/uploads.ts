/**
 * The files being sent to issues in this session, by upload target. They live
 * outside any one component, so files chosen in the New issue form keep
 * going, and show with their progress, on the new issue's page. A failed
 * file keeps the API's error, and whether a second try may get past it.
 * They last until the page is reloaded or the session ends: an access
 * change, which the API announces to the whole organisation, keeps them.
 */
import { useSyncExternalStore } from "react";

import { useServices } from "@/app/services-context.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { destinationFor } from "./upload-destinations.ts";

import type { IssueUploadTarget } from "./types.ts";
import type { UploadDestination } from "./upload-destinations.ts";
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
      /** Sending it again may work. */
      readonly canRetry: boolean;
    }
);

export interface IssueUploads {
  readonly subscribe: (listener: () => void) => () => void;
  /** The target's files being sent, or failed; the same list until it changes. */
  readonly entries: (target: IssueUploadTarget) => readonly IssueUpload[];
  /** Sends files the attachment rules take. */
  readonly send: (
    target: IssueUploadTarget,
    files: readonly CheckedFile[],
  ) => void;
  /** Sends a failed file again. */
  readonly retry: (target: IssueUploadTarget, id: number) => void;
  /** Takes a failed file off the list. */
  readonly dismiss: (target: IssueUploadTarget, id: number) => void;
  /** Forgets the uploads for a removed evidence entry. */
  readonly clearTarget: (target: IssueUploadTarget) => void;
}

interface QueuedFile {
  readonly target: IssueUploadTarget;
  readonly file: CheckedFile;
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

function targetKey(target: IssueUploadTarget) {
  if (target.kind === "evidence")
    return JSON.stringify([target.key, target.evidenceId]);

  // A project key never collides with an issue key, but the kind keeps them apart regardless.
  return JSON.stringify(
    target.kind === "project" ? ["project", target.key] : [target.key],
  );
}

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
  const files = new Map<number, QueuedFile>();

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
    if (!files.has(id)) return;

    update(key, (list) => list.map((each) => (each.id === id ? entry : each)));
  };

  const dismiss = (key: string, id: number) => {
    if (!lists.get(key)?.some((entry) => entry.id === id)) return;

    files.delete(id);
    update(key, (list) => list.filter((entry) => entry.id !== id));
  };

  const transmit = async (
    id: number,
    { target, file }: QueuedFile,
    destination: UploadDestination,
  ) => {
    if (!files.has(id)) return;

    const key = targetKey(target);

    try {
      const settle = await destination(file, (sent, total) => {
        replace(key, id, sending(file, id, Math.round((sent / total) * 100)));
      });

      if (!files.has(id)) return;

      await settle();
      dismiss(key, id);
    } catch (error_) {
      const error = toApiError(error_);

      replace(key, id, {
        id,
        name: file.file.name,
        size: file.file.size,
        state: "failed",
        error,
        // The evidence upload endpoint refuses a write when the entry is full.
        canRetry:
          retryable.has(error.kind) ||
          (target.kind === "evidence" && error.kind === "refused"),
      });
    }
  };

  const start = (id: number, queued: QueuedFile) => {
    void transmit(id, queued, destinationFor(services, queued.target));
  };

  const uploads: IssueUploads = {
    subscribe: (listener) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    entries: (target) => lists.get(targetKey(target)) ?? none,
    send: (target, checked) => {
      if (checked.length === 0) return;

      const started = checked.map((file) => ({
        queued: { target, file },
        entry: sending(file, nextUploadId()),
      }));

      for (const { queued, entry } of started) files.set(entry.id, queued);

      update(targetKey(target), (list) => [
        ...list,
        ...started.map(({ entry }) => entry),
      ]);

      for (const { queued, entry } of started) start(entry.id, queued);
    },
    retry: (target, id) => {
      const key = targetKey(target);
      const queued = files.get(id);
      const entry = lists.get(key)?.find((item) => item.id === id);

      if (queued === undefined || entry?.state !== "failed" || !entry.canRetry)
        return;

      replace(key, id, sending(queued.file, id));
      start(id, queued);
    },
    dismiss: (target, id) => {
      dismiss(targetKey(target), id);
    },
    clearTarget: (target) => {
      for (const entry of uploads.entries(target)) files.delete(entry.id);

      update(targetKey(target), () => none);
    },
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

/** One target's files being sent, or failed, re-rendering as they change. */
export function useIssueUploadList(target: IssueUploadTarget | null) {
  const uploads = useIssueUploads();
  const read = () => (target === null ? none : uploads.entries(target));

  return {
    uploads,
    entries: useSyncExternalStore(uploads.subscribe, read, read),
  };
}
