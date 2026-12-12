import { useState } from "react";

import { useIssueUploadList } from "@/integrations/issues/uploads.ts";

import { chooseFile } from "./upload-entry.ts";

import type { UploadEntry } from "./upload-entry.ts";

/**
 * The files being sent to one issue, or failed, and what can be done with
 * them: add more, send a failed one again, or take it off the list. A file
 * the attachment rules refuse is not sent; it says why until dismissed or
 * until the person leaves the issue, as it is held by this page alone.
 */
export function useIssueUploads(key: string) {
  const { uploads, entries } = useIssueUploadList(key);
  const [refused, setRefused] = useState<readonly UploadEntry[]>([]);

  return {
    entries: refused.length === 0 ? entries : [...entries, ...refused],
    handleFiles: (files: readonly File[]) => {
      const chosen = files.map((file) => chooseFile(file));

      setRefused((list) => [
        ...list,
        ...chosen.flatMap(({ entry, checked }) =>
          checked === null ? [entry] : [],
        ),
      ]);
      uploads.send(
        key,
        chosen.flatMap(({ checked }) => (checked === null ? [] : [checked])),
      );
    },
    handleRetry: (id: number) => {
      uploads.retry(key, id);
    },
    handleDismiss: (id: number) => {
      setRefused((list) => list.filter((entry) => entry.id !== id));
      uploads.dismiss(key, id);
    },
  };
}
