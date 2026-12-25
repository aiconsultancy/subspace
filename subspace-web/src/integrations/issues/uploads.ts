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

import {
  evidenceGone,
  evidenceKeyPublished,
  onEvidenceListChange,
  refreshIssueEvidence,
} from "./evidence-cache.ts";
import { createAttachmentQueue } from "./attachment-queue.ts";
import { destinationFor } from "./upload-destinations.ts";

import type { IssueUploadTarget } from "./types.ts";
import type { UploadJob } from "./upload-destinations.ts";
import type { Services } from "@/app/services.ts";
import type { ApiError, ApiErrorKind } from "@/lib/api/errors.ts";
import type { CheckedFile } from "@/lib/files/attachment-rules.ts";

export type IssueUpload = {
  readonly id: number;
  readonly name: string;
  readonly size: number;
  readonly idempotencyKey?: string | undefined;
} & (
  | { readonly state: "queued" }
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
  /** Cancels a pending attachment or takes a failed file off the list. */
  readonly dismiss: (target: IssueUploadTarget, id: number) => void;
  /** Forgets the uploads for a removed evidence entry. */
  readonly clearTarget: (target: IssueUploadTarget) => void;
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
  "uploadInProgress",
]);

/** One upload list per target: its kind, its issue or project, and its evidence entry if any. */
function targetKey(target: IssueUploadTarget) {
  return JSON.stringify([
    target.kind,
    target.key,
    target.kind === "evidence" ? target.evidenceId : null,
  ]);
}

function uploadIdentity(job: UploadJob, id: number) {
  const { file } = job;

  return {
    id,
    name: file.file.name,
    size: file.file.size,
    idempotencyKey: job.kind === "evidence" ? job.idempotencyKey : undefined,
  };
}

function sending(job: UploadJob, id: number, percent = 0): IssueUpload {
  return { ...uploadIdentity(job, id), state: "sending", percent };
}

// The queue outlives the issue page. Internal navigation keeps uploads running.
function warnOnUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
}

function initialEntry(job: UploadJob, id: number): IssueUpload {
  return job.kind === "evidence"
    ? sending(job, id)
    : { ...uploadIdentity(job, id), state: "queued" };
}

function createIssueUploads(services: Services) {
  let lists: ReadonlyMap<string, readonly IssueUpload[]> = new Map();
  const listeners = new Set<() => void>();
  // The files of the entries being sent or failed, to send again.
  const files = new Map<number, UploadJob>();
  // Uploads already seen published whose own reply has yet to arrive, to refresh after it.
  const published = new Set<number>();
  const attachments = createAttachmentQueue();

  const notify = () => {
    const sendingFiles = Array.from(lists.values()).some((list) =>
      list.some((entry) => entry.state !== "failed"),
    );

    if (sendingFiles) globalThis.addEventListener("beforeunload", warnOnUnload);
    else globalThis.removeEventListener("beforeunload", warnOnUnload);

    for (const listener of listeners) listener();
  };

  const update = (
    key: string,
    change: (list: readonly IssueUpload[]) => readonly IssueUpload[],
  ) => {
    const next = new Map(lists);
    const list = change(next.get(key) ?? none);

    if (list.length === 0) next.delete(key);
    else next.set(key, list);

    lists = next;

    notify();
  };

  const replace = (key: string, id: number, entry: IssueUpload) => {
    if (!files.has(id)) return;

    update(key, (list) => list.map((each) => (each.id === id ? entry : each)));
  };

  const dismiss = (key: string, id: number, cancel = false) => {
    if (!lists.get(key)?.some((entry) => entry.id === id)) return;

    if (cancel) attachments.cancel(id);
    files.delete(id);
    update(key, (list) => list.filter((entry) => entry.id !== id));
  };

  /**
   * A screenshot seen on its entry by its key is published, whatever its own reply says later:
   * the job ends there, so a later removal cannot bring it back or count it again.
   */
  const settlePublished = () => {
    for (const [id, job] of files) {
      if (
        job.kind === "evidence" &&
        evidenceKeyPublished(services.queryClient, job, job.idempotencyKey)
      ) {
        const key = targetKey(job);

        // Only an upload still being sent has a reply to come, which refreshes after it.
        if (
          lists
            .get(key)
            ?.some((entry) => entry.id === id && entry.state === "sending")
        )
          published.add(id);

        dismiss(key, id);
      }
    }
  };

  onEvidenceListChange(services.queryClient, () => {
    if (files.size > 0) settlePublished();
  });

  const transmit = async (id: number, job: UploadJob, signal?: AbortSignal) => {
    if (!files.has(id)) return;

    const key = targetKey(job);
    const destination = destinationFor(services, job);

    try {
      const settle = await destination((sent, total) => {
        replace(key, id, sending(job, id, Math.round((sent / total) * 100)));
      }, signal);

      const seen = published.delete(id);

      if (!files.has(id) && !seen) return;

      await settle();
      dismiss(key, id);
    } catch (error_) {
      published.delete(id);

      if (signal?.aborted) return;

      const error = toApiError(error_);

      // A removed entry or screenshot may still be on screen: read the evidence again.
      if (job.kind === "evidence" && evidenceGone(error))
        void refreshIssueEvidence(services.queryClient, job.key);

      replace(key, id, {
        ...uploadIdentity(job, id),
        state: "failed",
        error,
        // The evidence upload endpoint refuses a write when the entry is full.
        canRetry:
          retryable.has(error.kind) ||
          error.status === 408 ||
          (job.kind === "evidence" && error.kind === "refused"),
      });
    }
  };

  function enqueue(id: number, job: UploadJob) {
    if (job.kind === "evidence") {
      void transmit(id, job);

      return;
    }

    attachments.add(id, async (signal) => {
      replace(targetKey(job), id, sending(job, id));

      return transmit(id, job, signal);
    });
  }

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

      const started = checked.map((file) => {
        const queued: UploadJob =
          target.kind === "evidence"
            ? { ...target, file, idempotencyKey: crypto.randomUUID() }
            : { ...target, file };

        return { queued, entry: initialEntry(queued, nextUploadId()) };
      });

      for (const { queued, entry } of started) files.set(entry.id, queued);

      update(targetKey(target), (list) => [
        ...list,
        ...started.map(({ entry }) => entry),
      ]);

      for (const { queued, entry } of started) enqueue(entry.id, queued);
    },
    retry: (target, id) => {
      const key = targetKey(target);
      const queued = files.get(id);
      const entry = lists.get(key)?.find((item) => item.id === id);

      if (queued === undefined || entry?.state !== "failed" || !entry.canRetry)
        return;

      replace(key, id, initialEntry(queued, id));
      enqueue(id, queued);
    },
    dismiss: (target, id) => {
      dismiss(targetKey(target), id, true);
    },
    clearTarget: (target) => {
      for (const entry of uploads.entries(target)) {
        attachments.cancel(entry.id);
        files.delete(entry.id);
      }

      update(targetKey(target), () => none);
    },
  };

  return {
    uploads,
    clear: () => {
      attachments.clear();
      files.clear();
      published.clear();
      lists = new Map();

      notify();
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
