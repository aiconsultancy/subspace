import { ListStatus } from "@/components/patterns/ListStatus.tsx";

import { NewComment } from "./NewComment.tsx";
import { ThreadCard } from "./ThreadCard.tsx";

import type { DocumentComments } from "./use-document-comments.ts";

/** The threads on a document in the order of its text, and the form for a new one. */
export function CommentsPanel({
  comments,
}: {
  readonly comments: DocumentComments;
}) {
  const { query, count, more, threads } = comments;
  const loaded = count !== null;

  return (
    <section aria-label="Comments" className="flex min-w-0 flex-col gap-3">
      <ListStatus
        query={query}
        loaded={loaded}
        loading="Loading the comments"
        failed="The comments did not load."
      />
      {loaded && threads.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">No comments yet.</p>
      ) : null}
      {threads.length === 0 ? null : (
        <ol className="flex min-w-0 flex-col gap-3">
          {threads.map((thread) => (
            <ThreadCard
              key={thread.root.id}
              thread={thread}
              comments={comments}
            />
          ))}
        </ol>
      )}
      {more ? (
        <p className="text-[13px] text-muted-foreground">
          Only the first 2,000 comments are shown.
        </p>
      ) : null}
      <NewComment comments={comments} />
    </section>
  );
}
