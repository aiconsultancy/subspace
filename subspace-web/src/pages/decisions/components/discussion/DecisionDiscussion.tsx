import {
  commentFilters,
  showsAuthor,
  useCommentFilter,
} from "@/lib/hooks/use-comment-filter.ts";
import { CommentForm } from "@/components/patterns/comments/CommentForm.tsx";
import { CommentRuns } from "@/components/patterns/CommentRuns.tsx";
import { useDecisionComment } from "@/integrations/decisions/comments.ts";

import { Panel } from "@/components/patterns/Panel.tsx";
import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { DecisionThread } from "./DecisionThread.tsx";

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
    sendingDraft,
    notice,
    failure,
    write,
    add,
  } = useDecisionDiscussion(decision);

  const { target, filter, handleFilterChange, handlePosted } =
    useCommentFilter();

  const linkedComment = useDecisionComment(
    decision.id,
    supported ? target : undefined,
  );

  const items = comments.data?.items ?? [];
  const linked = linkedComment.data;
  const parent = linked?.parentCommentId;

  const missingParent = useDecisionComment(
    decision.id,
    comments.data?.more && parent && !items.some((item) => item.id === parent)
      ? parent
      : undefined,
  );

  const extra = parent ? missingParent.data : linked;

  const loaded =
    comments.data?.more && extra && !items.some((item) => item.id === extra.id)
      ? [...items, extra]
      : items;

  if (!supported || failure?.kind === "notFound") return null;

  const roots = order === "newest" ? loaded.toReversed() : loaded;

  const filters = commentFilters.map((choice) => ({
    ...choice,
    count: roots.filter((item) => showsAuthor(choice.id, item.author.kind))
      .length,
  }));

  const composer = writable ? (
    <CommentForm
      project={decision.projectKey}
      label="Add a comment"
      submitLabel="Comment"
      value={draft}
      busy={busy}
      readOnly={sendingDraft}
      notice={notice}
      onChange={setDraft}
      onSubmit={() => {
        void add(() => {
          handlePosted(me.kind);
        });
      }}
    />
  ) : (
    <p className="text-sm text-muted-foreground">
      Comments are read-only while the project is archived.
    </p>
  );

  return (
    <Panel title="Comments">
      <div className="flex flex-wrap justify-between gap-2">
        <ToggleTabs
          label="Whose comments"
          items={filters}
          current={filter}
          onSelect={handleFilterChange}
        />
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
      {items.length > 0 &&
      !roots.some((root) => showsAuthor(filter, root.author.kind)) ? (
        <p className="text-sm text-muted-foreground">
          No threads match this filter.
        </p>
      ) : null}
      <CommentRuns
        visible={(item) => showsAuthor(filter, item.author.kind)}
        className="flex flex-col gap-3"
        items={roots}
        root={(item) => item}
        renderThread={(root, hidden) => (
          <DecisionThread
            key={root.id}
            hidden={hidden}
            project={decision.projectKey}
            root={root}
            linkedReply={parent === root.id ? linked : undefined}
            user={me.userId}
            administrator={me.isAdmin}
            writable={writable}
            busy={busy}
            write={write}
          />
        )}
      />
      {comments.data?.more ? (
        <p className="text-sm text-muted-foreground">
          Only the first 2,000 comments are shown.
        </p>
      ) : null}
      {order === "oldest" ? composer : null}
    </Panel>
  );
}
