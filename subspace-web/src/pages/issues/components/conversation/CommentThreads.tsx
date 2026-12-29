import { CommentRuns } from "@/components/patterns/CommentRuns.tsx";
import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";

import { ArchivePaging } from "./ArchivePaging.tsx";
import { CommentThread } from "./CommentThread.tsx";
import { CommentWriter } from "./CommentWriter.tsx";
import { ThreadNotice } from "./ThreadNotice.tsx";

import { filterChoices, filterThreads, isStatus } from "./comment-filter.ts";
import type { CommentOrder } from "./thread-order.ts";
import { commentOrders, orderThreads } from "./thread-order.ts";

import type { Conversation } from "./use-conversation.ts";
import type { Thread } from "@/integrations/issues/api.ts";

type CommentFilter = ReturnType<typeof filterChoices>[number]["id"];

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

  const statusesInView = new Set(threads.filter((thread) => isStatus(thread)));
  const discussion = threads.filter(({ root }) => root.kind !== "status");

  // Keep the original API order for archive links, regardless of display order.
  const counted = archived
    ? threads.filter(
        (thread) => thread.root.kind !== "status" || statusesInView.has(thread),
      )
    : discussion;

  const shown = new Set(filterThreads(counted, filter));

  const ordered = orderThreads(threads, order);

  const statuses = ordered.filter(
    (thread) => statusesInView.has(thread) && (!archived || shown.has(thread)),
  );

  const showEmpty =
    shown.size === 0 && (counted.length > 0 || statuses.length === 0);

  const renderThread = (thread: Thread, hidden: boolean) => (
    <CommentThread
      key={thread.root.id}
      hidden={hidden}
      thread={thread}
      conversation={conversation}
      canDiscuss={canDiscuss}
      userId={userId}
    />
  );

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
          items={filterChoices(counted)}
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
      {statuses.length > 0 ? (
        <section
          aria-label="Status threads"
          className="rounded-lg border border-line bg-card px-3 pt-3"
        >
          <h5 className="text-sm font-semibold text-strong">
            {archived ? "Archived statuses" : "Current status"}
          </h5>
          <ol>{statuses.map((thread) => renderThread(thread, false))}</ol>
        </section>
      ) : null}
      {showEmpty ? (
        <p className="text-[13px] text-muted-foreground empty:hidden">
          {empty}
        </p>
      ) : null}
      <CommentRuns
        className="flex flex-col"
        items={ordered}
        root={(thread) => thread.root}
        replies={(thread) => thread.replies}
        visible={(thread) => shown.has(thread) && !statusesInView.has(thread)}
        renderThread={renderThread}
      />
      {archived && archive.threads ? (
        <ArchivePaging
          latest={Array.from(shown).at(-1)?.root.id}
          what="archived threads"
          paging={archive.threadPaging}
        />
      ) : null}
      {order === "oldest" ? writer : null}
    </div>
  );
}
