import { useRef } from "react";

import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";

import { useIdentity } from "@/integrations/identity/queries.ts";

import { ArchivedThreads } from "./ArchivedThreads.tsx";
import { CommentThread } from "./CommentThread.tsx";
import { commentFilters, filterThreads } from "./comment-filter.ts";

import type { CommentFilter } from "./comment-filter.ts";
import type { Conversation } from "./use-conversation.ts";
import type { Thread } from "@/integrations/issues/api.ts";

export interface CommentThreadsProps {
  readonly issueKey: string;
  readonly threads: readonly Thread[];
  /** Whose comments to show. */
  readonly filter: CommentFilter;
  readonly onFilterChange: (filter: CommentFilter) => void;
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
 * The issue's comment threads, oldest first, under "Comments", with the
 * choice of whose to show and how many threads each choice shows; a note
 * when it shows none.
 */
export function CommentThreads({
  threads,
  filter,
  onFilterChange,
  conversation,
  canDiscuss,
  userId,
  issueKey,
}: CommentThreadsProps) {
  const { me } = useIdentity();
  const supportsArchive = me.features.includes("issueThreadArchive");
  const canArchive = supportsArchive && canDiscuss && me.kind === "human";
  const archiveDisclosure = useRef<HTMLButtonElement>(null);

  const archive = async (root: Thread["root"]) => {
    if (await conversation.setArchived(root, true))
      archiveDisclosure.current?.focus();
  };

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
          onSelect={onFilterChange}
        />
      </div>
      {shown.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">
          {threads.length === 0 ? emptyText.all : emptyText[filter]}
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
              onArchive={canArchive ? archive : undefined}
            />
          ))}
        </ol>
      )}
      {supportsArchive ? (
        <ArchivedThreads
          key={issueKey}
          issueKey={issueKey}
          conversation={conversation}
          canRestore={canArchive}
          userId={userId}
          disclosureRef={archiveDisclosure}
        />
      ) : null}
    </div>
  );
}
