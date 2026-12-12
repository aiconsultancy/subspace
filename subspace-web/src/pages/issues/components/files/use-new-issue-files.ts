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
 */
export function useNewIssueFiles(enabled: boolean) {
  const [chosen, setChosen] = useState<readonly Chosen[]>([]);

  const handleFiles = (files: readonly File[]) => {
    setChosen((list) => [...list, ...files.map((file) => chooseFile(file))]);
  };

  const drop = useFileDrop(enabled, handleFiles);

  usePastedFiles(enabled, handleFiles, "dialog");

  return {
    entries: chosen.map(({ entry }) => entry),
    /** The files the rules take, to send once the issue exists. */
    accepted: chosen.flatMap(({ checked }) =>
      checked === null ? [] : [checked],
    ),
    drop,
    handleFiles,
    handleRemove: (id: number) => {
      setChosen((list) => list.filter(({ entry }) => entry.id !== id));
    },
  };
}
