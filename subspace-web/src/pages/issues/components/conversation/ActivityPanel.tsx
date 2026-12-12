import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";

import { ActivityList } from "./ActivityList.tsx";
import { CommentThreads } from "./CommentThreads.tsx";
import { CommentWriter } from "./CommentWriter.tsx";
import { useCommentFilter } from "./comment-filter.ts";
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
  const conversation = useConversation(issue, states, comments.handlePosted);
  const { lines, threads, problem } = conversation;

  if (problem)
    return (
      <Panel title="Activity">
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
      <Panel title="Activity">
        <output className="text-[13px] text-muted-foreground">
          Loading activity…
        </output>
      </Panel>
    );

  const writer = (
    <CommentWriter conversation={conversation} canDiscuss={canDiscuss} />
  );

  return (
    <Panel title="Activity">
      <ActivityList lines={lines} more={conversation.moreActivity} />
      <CommentThreads
        threads={threads}
        filter={comments.filter}
        onFilterChange={comments.handleFilterChange}
        order={order}
        onOrderChange={handleOrderChange}
        writer={writer}
        conversation={conversation}
        canDiscuss={canDiscuss}
        userId={userId}
      />
      {order === "oldest" ? writer : null}
    </Panel>
  );
}
