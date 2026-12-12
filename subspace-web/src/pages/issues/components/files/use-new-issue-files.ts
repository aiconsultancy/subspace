import { useState } from "react";

import { chooseFile } from "./upload-entry.ts";
import { useFileDrop } from "./use-file-drop.ts";
import { usePastedFiles } from "./use-pasted-files.ts";

import type { CheckedFile } from "@/lib/files/attachment-rules.ts";
import type { UploadEntry } from "./upload-entry.ts";

interface Chosen {
  readonly entry: UploadEntry;
  readonly checked: CheckedFile | null;
}

/**
 * Files chosen for an issue that does not exist yet, while `enabled`:
 * picked, dropped on the form (give it the drop handlers) or pasted in the
 * dialog outside its fields. Each is checked against the attachment rules
 * as it is chosen, and a refused one says why. Any can be taken out
 * before they are sent.
 *
 * `whileCreating` hands the files the rules take to the create and locks
 * the choice until it fails, so the files sent are the files shown.
 */
export function useNewIssueFiles(enabled: boolean) {
  const [chosen, setChosen] = useState<readonly Chosen[]>([]);
  const [locked, setLocked] = useState(false);

  const handleFiles = (files: readonly File[]) => {
    if (locked) return;

    setChosen((list) => [...list, ...files.map((file) => chooseFile(file))]);
  };

  // A drop while locked is still taken, so the browser does not open the file.
  const drop = useFileDrop(enabled, handleFiles);

  usePastedFiles(enabled && !locked, handleFiles, "dialog");

  const accepted = chosen.flatMap(({ checked }) =>
    checked === null ? [] : [checked],
  );

  return {
    entries: chosen.map(({ entry }) => entry),
    drop: { ...drop, dragging: drop.dragging && !locked },
    locked,
    handleFiles,
    handleRemove: (id: number) => {
      if (locked) return;

      setChosen((list) => list.filter(({ entry }) => entry.id !== id));
    },
    whileCreating: async (
      create: (files: readonly CheckedFile[]) => Promise<void>,
    ) => {
      setLocked(true);

      try {
        await create(accepted);
      } catch (error) {
        setLocked(false);
        throw error;
      }
    },
  };
}
