import { useMemo } from "react";

import { usePlacedMarkdown } from "@/components/content/index.ts";
import { useDocumentThreads } from "@/integrations/documents/comments.ts";
import { unlessGone } from "@/lib/api/errors.ts";

import { placeThreads } from "./placed-threads.ts";

import type { ProjectDocument } from "@/integrations/documents/types.ts";
import type { PlacedThread } from "./placed-threads.ts";

const longestLabel = 80;

function markLabel({ root, words }: PlacedThread) {
  const quote = words ?? "";

  const short =
    quote.length > longestLabel ? `${quote.slice(0, longestLabel)}…` : quote;

  return `Comment by ${root.actualAuthor.displayName} on “${short}”`;
}

/**
 * The threads on a document, in the order of its text, and the text to draw
 * their marks in: null unless `marked`, or when the document is empty.
 */
export function usePlacedThreads(
  { id, content }: Pick<ProjectDocument, "content" | "id">,
  marked: boolean,
) {
  const query = useDocumentThreads(id);
  const data = unlessGone(query.data, query.error);

  const rendered = usePlacedMarkdown(
    marked && content.trim() !== "" ? content : null,
  );

  const threads = useMemo(
    () =>
      placeThreads(data?.threads ?? [], content, rendered?.positions ?? null),
    [data, content, rendered],
  );

  const marks = useMemo(
    () =>
      threads.flatMap((thread) =>
        thread.mark
          ? [{ ...thread.mark, id: thread.root.id, label: markLabel(thread) }]
          : [],
      ),
    [threads],
  );

  return {
    query,
    /** How many comments there are to read; null until they are read. */
    count: data
      ? threads
          .flatMap(({ root, replies }) => [root, ...replies])
          .filter(({ deletedAt }) => deletedAt === null).length
      : null,
    more: data?.more === true,
    rendered,
    threads,
    marks,
  };
}
