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

/** A file picked, dropped or pasted, with the result of its checks. */
export type StagedFile = ReturnType<typeof chooseFile>;

interface PendingIssueFilesOptions {
  readonly scope: PasteScope;
  /** Files staged by an earlier form for the same draft. */
  readonly initial?: readonly StagedFile[];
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
    initial = [],
  }: PendingIssueFilesOptions,
) {
  const [chosen, setChosen] = useState<readonly StagedFile[]>(initial);

  const [locked, setLocked] = useState(false);

  const handleFiles = (files: readonly File[]) => {
    if (!enabled || locked) return;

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

  const drop = useFileDrop(enabled && !locked, handleFiles);

  usePastedFiles(enabled && !locked, handleFiles, scope, filesInFields);

  const accepted = chosen.flatMap(({ checked }) =>
    checked === null ? [] : [checked],
  );

  return {
    entries: chosen.map(({ entry }) => entry),
    staged: chosen,
    accepted,
    drop,
    locked,
    handleFiles,
    handleRemove: (id: number) => {
      if (!enabled || locked) return;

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
