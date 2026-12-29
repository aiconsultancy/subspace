import type {
  ProjectDocument,
  ReviewDraft,
} from "@/integrations/documents/types.ts";

interface ChangesProps {
  readonly document: ProjectDocument;
  readonly draft: ReviewDraft;
}

/** Bound the comparison even for a 200,000 character document. Show all the
 * changed lines as one block, leaving out matching lines before and after. */
export function ChangedLines({ document, draft }: ChangesProps) {
  const old = document.content.split("\n");
  const next = draft.content.split("\n");
  let start = 0;

  while (start < old.length && old[start] === next[start]) start += 1;
  let end = 0;

  while (
    end < Math.min(old.length, next.length) - start &&
    old.at(-end - 1) === next.at(-end - 1)
  )
    end += 1;
  const before = old.slice(start, old.length - end);
  const after = next.slice(start, next.length - end);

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
      {before.length > 0 ? (
        <del className="block bg-danger/10 px-2 py-1 no-underline">
          − {before.join("\n− ")}
        </del>
      ) : null}
      {after.length > 0 ? (
        <ins className="block bg-success/10 px-2 py-1 no-underline">
          + {after.join("\n+ ")}
        </ins>
      ) : null}
      {start === old.length &&
      start === next.length &&
      document.title === draft.title ? (
        <p className="p-2">No changes.</p>
      ) : null}
    </div>
  );
}
