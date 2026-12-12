import { useState } from "react";

import { useIssueUploadList } from "@/integrations/issues/uploads.ts";

import { chooseFile } from "./upload-entry.ts";
import { useFileDrop } from "./use-file-drop.ts";
import { usePastedFiles } from "./use-pasted-files.ts";

import type { IssueUploadTarget } from "@/integrations/issues/types.ts";
import type { UploadEntry } from "./upload-entry.ts";

/** Progress and retry actions for a single upload target. */
export function useTargetUploads(target: IssueUploadTarget) {
  const { uploads, entries } = useIssueUploadList(target);

  return {
    uploads,
    entries,
    handleRetry: (id: number) => {
      uploads.retry(target, id);
    },
    handleDismiss: (id: number) => {
      uploads.dismiss(target, id);
    },
  };
}

/**
 * Files refused by the attachment rules stay on this issue page until
 * dismissed or until the person leaves the issue. Only checked files
 * enter the session's upload queue.
 */
export function useAttachmentUploads(
  key: string,
  canEdit: boolean,
  pasteEnabled: boolean,
) {
  const target = { key, kind: "attachment" } as const;

  const { uploads, entries, handleRetry, handleDismiss } =
    useTargetUploads(target);

  const [refused, setRefused] = useState<readonly UploadEntry[]>([]);

  function handleFiles(files: readonly File[]) {
    const chosen = files.map((file) => chooseFile(file));

    setRefused((list) => [
      ...list,
      ...chosen.flatMap(({ entry, checked }) =>
        checked === null ? [entry] : [],
      ),
    ]);
    uploads.send(
      target,
      chosen.flatMap(({ checked }) => (checked === null ? [] : [checked])),
      uploads.generation,
    );
  }

  const drop = useFileDrop(canEdit, handleFiles);

  usePastedFiles(canEdit && pasteEnabled, handleFiles);

  return {
    entries: refused.length === 0 ? entries : [...entries, ...refused],
    drop,
    handleFiles,
    handleRetry,
    handleDismiss: (id: number) => {
      setRefused((list) => list.filter((entry) => entry.id !== id));
      handleDismiss(id);
    },
  };
}
