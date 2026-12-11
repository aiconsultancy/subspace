import { useSyncExternalStore } from "react";

import { useServices } from "@/app/services-context.ts";

import { issueUploadsFor } from "./issue-uploads.ts";

/** The session's uploads, to send files to an issue not on screen yet. */
export function useUploadQueue() {
  return issueUploadsFor(useServices());
}

/**
 * The files being sent to one issue, or failed, and what can be done with
 * them: add more, send a failed one again, or take it off the list.
 */
export function useIssueUploads(key: string) {
  const uploads = useUploadQueue();

  const read = () => uploads.entries(key);
  const entries = useSyncExternalStore(uploads.subscribe, read, read);

  return {
    entries,
    handleFiles: (files: readonly File[]) => {
      uploads.add(key, files);
    },
    handleRetry: (id: number) => {
      uploads.retry(key, id);
    },
    handleDismiss: (id: number) => {
      uploads.dismiss(key, id);
    },
  };
}
