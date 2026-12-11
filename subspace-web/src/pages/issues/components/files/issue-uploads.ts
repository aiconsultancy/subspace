/**
 * The files being sent to issues in this session, by issue key. They live
 * outside any one component, so files chosen in the New issue form keep
 * going, and show with their progress, on the new issue's page. Access
 * resets (sign-out, a changed access) clear them.
 */
import { externalStore } from "@/components/content/external-store.ts";
import { uploadAttachment } from "@/integrations/issues/api.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import { enterFile, nextEntryId } from "./upload-entry.ts";

import type { Services } from "@/app/services.ts";
import type { ApiErrorKind } from "@/lib/api/errors.ts";
import type { CheckedFile, UploadEntry } from "./upload-entry.ts";

export interface IssueUploads {
  readonly subscribe: (listener: () => void) => () => void;
  /** The issue's files being sent, or failed; the same list until it changes. */
  readonly entries: (key: string) => readonly UploadEntry[];
  /** Checks the files against the rules and sends those they take. */
  readonly add: (key: string, files: readonly File[]) => void;
  /** Sends files already checked (chosen before the issue existed). */
  readonly send: (key: string, files: readonly CheckedFile[]) => void;
  /** Sends a failed file again. */
  readonly retry: (key: string, id: number) => void;
  /** Takes a failed file off the list. */
  readonly dismiss: (key: string, id: number) => void;
}

const none: readonly UploadEntry[] = [];

/** Failures a second try may get past. */
const retryable: ReadonlySet<ApiErrorKind> = new Set([
  "network",
  "server",
  "unavailable",
  "unknown",
]);

function createIssueUploads(services: Services) {
  const store = externalStore<ReadonlyMap<string, readonly UploadEntry[]>>(
    new Map(),
  );

  // The files of the entries being sent or failed, to send again.
  const files = new Map<number, CheckedFile>();

  const update = (
    key: string,
    change: (list: readonly UploadEntry[]) => readonly UploadEntry[],
  ) => {
    const next = new Map(store.get());
    const list = change(next.get(key) ?? none);

    if (list.length === 0) next.delete(key);
    else next.set(key, list);

    store.set(next);
  };

  const replace = (
    key: string,
    id: number,
    change: (entry: UploadEntry) => UploadEntry,
  ) => {
    update(key, (list) =>
      list.map((entry) => (entry.id === id ? change(entry) : entry)),
    );
  };

  const dismiss = (key: string, id: number) => {
    files.delete(id);
    update(key, (list) => list.filter((entry) => entry.id !== id));
  };

  const transmit = async (key: string, id: number, file: CheckedFile) => {
    try {
      await uploadAttachment(services.api, key, file, (sent, total) => {
        const percent = Math.round((sent / total) * 100);

        replace(key, id, (entry) =>
          entry.state === "sending" ? { ...entry, percent } : entry,
        );
      });
      // The file leaves the list once the issue's files show it.
      await services.queryClient.invalidateQueries({
        queryKey: issueKeys.attachments(key),
      });
      dismiss(key, id);
    } catch (error) {
      const problem = toApiError(error);

      replace(key, id, ({ id: same, name, size }) => ({
        id: same,
        name,
        size,
        state: "failed",
        problem: writeProblem(problem, "file"),
        canRetry: retryable.has(problem.kind),
      }));
    }
  };

  const start = (
    key: string,
    entered: readonly {
      readonly entry: UploadEntry;
      readonly checked: CheckedFile | null;
    }[],
  ) => {
    update(key, (list) => [...list, ...entered.map(({ entry }) => entry)]);

    for (const { entry, checked } of entered)
      if (checked !== null) {
        files.set(entry.id, checked);
        void transmit(key, entry.id, checked);
      }
  };

  const uploads: IssueUploads = {
    subscribe: store.subscribe,
    entries: (key) => store.get().get(key) ?? none,
    add: (key, chosen) => {
      start(
        key,
        chosen.map((file) => enterFile(file, "sending")),
      );
    },
    send: (key, checked) => {
      start(
        key,
        checked.map((file) => ({
          entry: {
            id: nextEntryId(),
            name: file.file.name,
            size: file.file.size,
            state: "sending",
            percent: 0,
          },
          checked: file,
        })),
      );
    },
    retry: (key, id) => {
      const file = files.get(id);

      if (file === undefined) return;

      replace(key, id, ({ name, size }) => ({
        id,
        name,
        size,
        state: "sending",
        percent: 0,
      }));
      void transmit(key, id, file);
    },
    dismiss,
  };

  return {
    uploads,
    clear: () => {
      files.clear();
      store.set(new Map());
    },
  };
}

const sessions = new WeakMap<Services, IssueUploads>();

/** The uploads for these services, cleared with their access resets. */
export function issueUploadsFor(services: Services): IssueUploads {
  const existing = sessions.get(services);

  if (existing !== undefined) return existing;

  const { uploads, clear } = createIssueUploads(services);

  sessions.set(services, uploads);
  services.accessResets.register(clear);

  return uploads;
}
