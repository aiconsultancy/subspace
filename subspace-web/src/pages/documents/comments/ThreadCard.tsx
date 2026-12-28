import { cn } from "cn";
import { useRef } from "react";

import { PassageQuote } from "./PassageQuote.tsx";
import { ThreadActions } from "./ThreadActions.tsx";
import { ThreadComment } from "./ThreadComment.tsx";
import { useThreadWrites } from "./use-thread-writes.ts";

import type { PlacedThread } from "./placed-threads.ts";
import type { DocumentComments } from "./use-document-comments.ts";

interface ThreadCardProps {
  readonly thread: PlacedThread;
  readonly comments: DocumentComments;
}

/** A thread: what it is about, its comments, and what can be done with it. */
export function ThreadCard({ thread, comments }: ThreadCardProps) {
  const { root, replies, more, words, gone, mark } = thread;
  const card = useRef<HTMLLIElement>(null);
  const writes = useThreadWrites(comments.documentId, card);

  return (
    <li
      ref={card}
      id={`thread-${root.id}`}
      tabIndex={-1}
      className={cn(
        "flex min-w-0 scroll-mt-20 scroll-mb-4 flex-col gap-2 rounded-lg border bg-background p-3 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid",
        comments.active === root.id ? "border-primary" : "border-line",
      )}
    >
      {words === null ? null : (
        <PassageQuote
          words={words}
          onShow={
            mark &&
            (() => {
              comments.showMark(root.id);
            })
          }
        >
          {gone ? (
            <p className="mt-1 text-xs">
              From revision {root.passage?.revisionNumber}. This passage is no
              longer in the text.
            </p>
          ) : null}
        </PassageQuote>
      )}
      <ol className="flex min-w-0 flex-col gap-2 text-sm [&_article]:rounded-none [&_article]:outline-offset-4 [&>li:last-child_article]:border-b-0 [&>li:last-child_article]:pb-0">
        {[root, ...replies].map((comment) => (
          <li key={comment.id} className="min-w-0">
            <ThreadComment
              comment={comment}
              comments={comments}
              writes={writes}
            />
          </li>
        ))}
      </ol>
      {more ? (
        <p className="text-[13px] text-muted-foreground">
          Only part of this thread is shown.
        </p>
      ) : null}
      <ThreadActions root={root} comments={comments} writes={writes} />
      {writes.problem === null ? null : (
        <p role="alert" className="text-sm text-danger">
          {writes.problem}
        </p>
      )}
    </li>
  );
}
