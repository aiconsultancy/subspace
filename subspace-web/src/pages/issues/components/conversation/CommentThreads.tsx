import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";

import { ThreadNotice } from "./ThreadNotice.tsx";
import { CommentThread } from "./CommentThread.tsx";
import { CommentWriter } from "./CommentWriter.tsx";
import { commentFilters, filterThreads } from "./comment-filter.ts";
import { commentOrders, orderThreads } from "./thread-order.ts";

import type { CommentFilter } from "./comment-filter.ts";
import type { Conversation } from "./use-conversation.ts";
import type { Thread } from "@/integrations/issues/api.ts";
import type { CommentOrder } from "@/lib/comment-order.ts";

export interface CommentThreadsProps {
  readonly threads: readonly Thread[];
  /** Whose comments to show. */
  readonly filter: CommentFilter;
  readonly onFilterChange: (filter: CommentFilter) => void;
  /** Which threads come first. */
  readonly order: CommentOrder;
  readonly onOrderChange: (order: CommentOrder) => void;
  readonly conversation: Conversation;
  readonly canDiscuss: boolean;
  readonly userId: string;
}

const emptyText: Readonly<Record<CommentFilter, string>> = {
  all: "No comments yet.",
  people: "No comments from people yet.",
  agents: "No comments from agents yet.",
};

function archiveEmpty(threads: readonly Thread[] | undefined) {
  if (!threads) return null;

  return threads.length === 0
    ? "No archived threads."
    : "No archived threads match this filter.";
}

/**
 * The issue's comment threads under "Comments", in the chosen order, with
 * the choice of whose to show and how many threads each choice shows
 * beside the heading, and the choice of order at the row's right edge; a
 * note when it shows none. The comment box goes
 * under the header, above the threads, when the newest come first, and
 * under the threads when the oldest do.
 */
export function CommentThreads({
  threads: active,
  filter,
  onFilterChange,
  order,
  onOrderChange,
  conversation,
  canDiscuss,
  userId,
}: CommentThreadsProps) {
  const { archive } = conversation;
  const { archived, headingRef, supported, handleSelect } = archive;
  const threads = archived ? (archive.threads ?? []) : active;
  const shown = orderThreads(filterThreads(threads, filter), order);

  const empty = archived
    ? archiveEmpty(archive.threads)
    : emptyText[threads.length === 0 ? "all" : filter];

  const writer = archived ? null : (
    <CommentWriter conversation={conversation} canDiscuss={canDiscuss} />
  );

  return (
    <div className="flex flex-col gap-2">
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
        <h4
          ref={headingRef}
          tabIndex={-1}
          className="text-sm font-semibold text-strong focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
        >
          Comments
        </h4>
        <ToggleTabs
          label="Whose comments"
          items={commentFilters.map((choice) => ({
            ...choice,
            count: filterThreads(threads, choice.id).length,
          }))}
          current={filter}
          onSelect={onFilterChange}
        />
        {supported ? (
          <ToggleTabs
            label="Thread status"
            items={[
              { id: "active", label: "Active" },
              { id: "archived", label: "Archived" },
            ]}
            current={archived ? "archived" : "active"}
            onSelect={handleSelect}
          />
        ) : null}
        {/* At the right edge, and right-aligned on its own line when the row wraps. */}
        <div className="ml-auto min-w-0">
          <ToggleTabs
            label="Comment order"
            items={commentOrders}
            current={order}
            onSelect={onOrderChange}
          />
        </div>
      </div>
      <ThreadNotice conversation={conversation} />
      {order === "newest" ? writer : null}
      {shown.length === 0 ? (
        <p className="text-[13px] text-muted-foreground empty:hidden">
          {empty}
        </p>
      ) : (
        <ol className="flex flex-col">
          {shown.map((thread) => (
            <CommentThread
              key={thread.root.id}
              thread={thread}
              conversation={conversation}
              canDiscuss={canDiscuss}
              userId={userId}
            />
          ))}
        </ol>
      )}
      {order === "oldest" ? writer : null}
    </div>
  );
}
