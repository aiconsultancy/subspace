import { FileCounts } from "./FileCounts.tsx";

import type { Ref } from "react";
import type { CrewDiffFile } from "@/integrations/fleets/types.ts";

/** Select each row by position because two file names can display identically. */
export function FileList({
  files,
  index,
  onSelect,
  listRef,
}: {
  readonly listRef: Ref<HTMLUListElement>;
  readonly files: readonly CrewDiffFile[];
  readonly index: number;
  readonly onSelect: (index: number) => void;
}) {
  return (
    <ul
      ref={listRef}
      aria-label="Changed files"
      className="max-h-52 divide-y divide-line overflow-y-auto rounded-md border border-line md:max-h-[45dvh]"
    >
      {files.map((file, row) => (
        // A display path may collide even when all other file metadata matches.
        // oxlint-disable-next-line react/no-array-index-key -- Rows in an immutable snapshot are appended in server order.
        <li key={`${row}:${file.path}`}>
          <button
            type="button"
            className="flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left hover:bg-secondary-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring aria-pressed:bg-select"
            aria-pressed={index === row}
            onClick={() => {
              onSelect(row);
            }}
          >
            <span className="min-w-0 wrap-anywhere font-mono text-xs text-strong">
              {file.path}
            </span>
            <span className="sr-only">{` ${file.status}`}</span>
            <FileCounts additions={file.additions} deletions={file.deletions} />
          </button>
        </li>
      ))}
    </ul>
  );
}
