import { useDecisionComment } from "@/integrations/decisions/comments.ts";
import { useTargetComment } from "@/lib/hooks/use-comment-anchor.ts";
import { Panel } from "@/components/patterns/Panel.tsx";
import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { DecisionThread } from "./DecisionThread.tsx";
import { DiscussionForm } from "./DiscussionForm.tsx";

import { useDecisionDiscussion } from "./use-decision-discussion.ts";
import type { DecisionDetail } from "@/integrations/decisions/types.ts";

const orders = [
  { id: "newest", label: "Newest first" },
  { id: "oldest", label: "Oldest first" },
] as const;

export function DecisionDiscussion({
  decision,
}: {
  readonly decision: DecisionDetail;
}) {
  const {
    me,
    supported,
    writable,
    comments,
    busy,
    order,
    changeOrder,
    draft,
    setDraft,
    notice,
    failure,
    write,
    add,
  } = useDecisionDiscussion(decision);

  const target = useTargetComment();

  const linkedComment = useDecisionComment(
    decision.id,
    supported ? target : undefined,
  );

  if (!supported || failure?.kind === "notFound") return null;

  const items = comments.data?.items ?? [];
  const roots = order === "newest" ? items.toReversed() : items;

  const composer = writable ? (
    <DiscussionForm
      project={decision.projectKey}
      label="Add a comment"
      submit="Comment"
      value={draft}
      busy={busy}
      notice={notice}
      onChange={setDraft}
      onSubmit={() => {
        void add();
      }}
    />
  ) : (
    <p className="text-sm text-muted-foreground">
      Comments are read-only while the project is archived.
    </p>
  );

  return (
    <Panel title="Comments">
      <div className="flex justify-end">
        <ToggleTabs
          label="Comment order"
          items={orders}
          current={order}
          onSelect={changeOrder}
        />
      </div>
      {order === "newest" ? composer : null}
      {failure ? (
        <ProblemState
          error={failure}
          what="comments"
          onRetry={() => {
            void comments.refetch();
          }}
        />
      ) : null}
      {comments.isPending ? (
        <p className="text-sm text-muted-foreground">Loading comments…</p>
      ) : null}
      {comments.isSuccess && items.length === 0 ? (
        <p className="text-sm text-muted-foreground">No comments yet.</p>
      ) : null}
      <ol className="flex flex-col gap-3">
        {roots.map((root) => (
          <DecisionThread
            key={root.id}
            project={decision.projectKey}
            root={root}
            linkedReply={
              linkedComment.data?.parentCommentId === root.id
                ? target
                : undefined
            }
            user={me.userId}
            administrator={me.isAdmin}
            writable={writable}
            busy={busy}
            write={write}
          />
        ))}
      </ol>
      {comments.data?.more ? (
        <p className="text-sm text-muted-foreground">
          Only the first 2,000 comments are shown.
        </p>
      ) : null}
      {order === "oldest" ? composer : null}
    </Panel>
  );
}
