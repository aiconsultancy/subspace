import { diffArrays } from "diff";
import { useMemo } from "react";

import type {
  ProjectDocument,
  ReviewDraft,
} from "@/integrations/documents/types.ts";

interface ChangesProps {
  readonly document: Pick<ProjectDocument, "title" | "content">;
  readonly draft: Pick<ReviewDraft, "title" | "content">;
}

function context(lines: readonly string[]) {
  if (lines.length <= 5) return lines.join("\n");

  return [
    ...lines.slice(0, 2),
    `… ${lines.length - 4} unchanged lines …`,
    ...lines.slice(-2),
  ].join("\n");
}

/** Bound both the diff search and the number of rendered blocks. Preserve
 * blank lines, including a final newline, by comparing arrays of lines. */
function changes(before: string, after: string) {
  const runs = diffArrays(before.split("\n"), after.split("\n"), {
    maxEditLength: 256,
  });

  if (!runs) return;
  let offset = 0;
  const blocks = [];

  for (const run of runs) {
    offset += run.count;

    if (!run.removed && !run.added && (run === runs[0] || run === runs.at(-1)))
      continue;
    blocks.push({ ...run, offset });
  }

  return blocks;
}

export function ChangedLines({ document, draft }: ChangesProps) {
  const blocks = useMemo(
    () => changes(document.content, draft.content),
    [document.content, draft.content],
  );

  return (
    <div className="max-h-44 overflow-auto rounded-md border border-line font-mono text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap">
      {document.title === draft.title ? null : (
        <>
          <del className="block bg-danger/10 px-2 py-1 no-underline">
            − {document.title}
          </del>
          <ins className="block bg-success/10 px-2 py-1 no-underline">
            + {draft.title}
          </ins>
        </>
      )}
      {blocks?.map(({ removed, added, value, offset }) => {
        if (removed)
          return (
            <del
              key={offset}
              className="block bg-danger/10 px-2 py-1 no-underline"
            >
              − {value.join("\n− ")}
            </del>
          );

        if (added)
          return (
            <ins
              key={offset}
              className="block bg-success/10 px-2 py-1 no-underline"
            >
              + {value.join("\n+ ")}
            </ins>
          );

        return (
          <p key={offset} className="px-2 py-1">
            {context(value)}
          </p>
        );
      })}
      {blocks ? null : (
        <p className="p-2">
          Too many changes to highlight. Compare the full draft and published
          revision below.
        </p>
      )}
      {blocks?.length === 0 && document.title === draft.title ? (
        <p className="p-2">No changes.</p>
      ) : null}
    </div>
  );
}
