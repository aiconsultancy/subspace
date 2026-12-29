import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { retryIds } from "@/pages/issues/components/detail/use-moving-focus.ts";

import { ActivityList } from "./ActivityList.tsx";
import { CommentThreads } from "./CommentThreads.tsx";
import { useCommentFilter } from "@/lib/hooks/use-comment-filter.ts";
import { useThreadOrder } from "./thread-order.ts";
import { useConversation } from "./use-conversation.ts";

import type {
  IssueDetail,
  WorkflowState,
} from "@/integrations/issues/types.ts";

export interface ActivityPanelProps {
  readonly issue: IssueDetail;
  readonly states: readonly WorkflowState[] | undefined;
  /** The person may comment, reply, edit and resolve. */
  readonly canDiscuss: boolean;
  readonly userId: string;
}

/**
 * What happened to the issue, its comment threads and the comment box:
 * above the threads when the newest come first, under them when the
 * oldest do.
 */
export function ActivityPanel({
  issue,
  states,
  canDiscuss,
  userId,
}: ActivityPanelProps) {
  const comments = useCommentFilter();
  const { order, handleOrderChange } = useThreadOrder();

  const conversation = useConversation(issue, states, (comment) => {
    comments.handlePosted(comment.actualAuthor.kind);
  });

  const { lines, threads, problem } = conversation;

  if (problem)
    return (
      <Panel title="Activity" headingId={retryIds.activity}>
        <ProblemState
          level={3}
          error={problem}
          what="issue"
          onRetry={conversation.handleRetry}
        />
      </Panel>
    );

  if (lines === undefined || threads === undefined)
    return (
      <Panel title="Activity" headingId={retryIds.activity}>
        <output className="text-[13px] text-muted-foreground">
          Loading activity…
        </output>
      </Panel>
    );

  return (
    <Panel title="Activity" headingId={retryIds.activity}>
      <ActivityList lines={lines} more={conversation.moreActivity} />
      <CommentThreads
        threads={threads}
        filter={comments.filter}
        onFilterChange={comments.handleFilterChange}
        order={order}
        onOrderChange={handleOrderChange}
        conversation={conversation}
        canDiscuss={canDiscuss}
        userId={userId}
      />
    </Panel>
  );
}
