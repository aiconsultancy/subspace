import { useState } from "react";

import { ToggleTabs } from "@/pages/issues/components/list/ToggleTabs.tsx";

import { CommentThread } from "./CommentThread.tsx";
import {
  commentFilters,
  defaultCommentFilter,
  filterThreads,
} from "./comment-filter.ts";

import type { CommentFilter } from "./comment-filter.ts";
import type { Conversation } from "./use-conversation.ts";
import type { Thread } from "@/integrations/issues/api.ts";

export interface CommentThreadsProps {
  readonly threads: readonly Thread[];
  readonly conversation: Conversation;
  readonly canDiscuss: boolean;
  readonly userId: string;
}

const emptyText: Readonly<Record<CommentFilter, string>> = {
  all: "No comments yet.",
  people: "No comments from people yet.",
  agents: "No comments from agents yet.",
};

/**
 * The issue's comment threads, oldest first, under "Comments", with a
 * choice of whose to show (people's at first); a note when there are none.
 */
export function CommentThreads({
  threads,
  conversation,
  canDiscuss,
  userId,
}: CommentThreadsProps) {
  const [filter, setFilter] = useState(defaultCommentFilter);

  if (threads.length === 0)
    return (
      <p className="text-[13px] text-muted-foreground">No comments yet.</p>
    );

  const shown = filterThreads(threads, filter);

  return (
    <div className="flex flex-col gap-2">
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-semibold text-strong">Comments</h4>
        <ToggleTabs
          label="Whose comments"
          items={commentFilters.map((choice) => ({
            ...choice,
            count: filterThreads(threads, choice.id).length,
          }))}
          current={filter}
          onSelect={setFilter}
        />
      </div>
      {shown.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">{emptyText[filter]}</p>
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
    </div>
  );
}
