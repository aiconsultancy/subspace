import { useState } from "react";

import { attachmentPolicy } from "@/lib/files/attachment-rules.ts";

import { chooseFile } from "./upload-entry.ts";
import { useFileDrop } from "./use-file-drop.ts";
import { usePastedFiles } from "./use-pasted-files.ts";

import type {
  CheckedFile,
  UploadPolicy,
} from "@/lib/files/attachment-rules.ts";
import type { PasteScope } from "./use-pasted-files.ts";
import type { RefObject } from "react";

interface PendingIssueFilesOptions {
  readonly scope: PasteScope;
  readonly policy?: UploadPolicy;
  readonly filesInFields?: RefObject<HTMLElement | null>;
  readonly limit?: { readonly spaces: number; readonly message: string };
}

/**
 * Checks files picked, dropped or pasted into a form and stages them until
 * it saves. While a new issue is being created, the choice is locked so the
 * files sent are the files shown.
 */
export function usePendingIssueFiles(
  enabled: boolean,
  {
    scope,
    policy = attachmentPolicy,
    filesInFields,
    limit,
  }: PendingIssueFilesOptions,
) {
  const [chosen, setChosen] = useState<
    readonly ReturnType<typeof chooseFile>[]
  >([]);

  const [locked, setLocked] = useState(false);

  const handleFiles = (files: readonly File[]) => {
    if (locked) return;

    setChosen((list) => {
      let spaces =
        (limit?.spaces ?? Number.POSITIVE_INFINITY) -
        list.filter(({ checked }) => checked !== null).length;

      const additions = files.map((file) => {
        const entered = chooseFile(file, {
          policy,
          limitProblem: spaces <= 0 ? limit?.message : undefined,
        });

        if (entered.checked !== null) spaces -= 1;

        return entered;
      });

      return [...list, ...additions];
    });
  };

  // Take locked drops too, so the browser does not open the file.
  const drop = useFileDrop(enabled, handleFiles);

  usePastedFiles(enabled && !locked, handleFiles, scope, filesInFields);

  const accepted = chosen.flatMap(({ checked }) =>
    checked === null ? [] : [checked],
  );

  return {
    entries: chosen.map(({ entry }) => entry),
    accepted,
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
