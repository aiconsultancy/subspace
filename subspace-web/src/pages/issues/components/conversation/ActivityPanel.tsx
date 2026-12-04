import { Callout } from "@/components/patterns/Callout.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Panel } from "@/pages/issues/components/detail/Panel.tsx";
import { useSignInAgain } from "@/pages/issues/use-sign-in-again.ts";

import { ActivityList } from "./ActivityList.tsx";
import { CommentThreads } from "./CommentThreads.tsx";
import { Composer } from "./Composer.tsx";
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

/** What happened to the issue, its comment threads and the composer. */
export function ActivityPanel({
  issue,
  states,
  canDiscuss,
  userId,
}: ActivityPanelProps) {
  const conversation = useConversation(issue, states);
  const signIn = useSignInAgain();
  const { lines, threads, problem } = conversation;

  if (problem)
    return (
      <Panel title="Activity">
        <ProblemState
          level={3}
          error={problem}
          what="issue"
          onRetry={conversation.handleRetry}
          onSignIn={signIn}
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

  return (
    <Panel title="Activity">
      <ActivityList lines={lines} more={conversation.moreActivity} />
      <CommentThreads
        threads={threads}
        conversation={conversation}
        canDiscuss={canDiscuss}
        userId={userId}
      />
      {conversation.notice === null ? null : (
        <Callout tone="warning">{conversation.notice}</Callout>
      )}
      {canDiscuss ? (
        <Composer conversation={conversation} />
      ) : (
        <p className="text-[13px] text-muted-foreground">
          Viewers can read comments but not add them.
        </p>
      )}
    </Panel>
  );
}
