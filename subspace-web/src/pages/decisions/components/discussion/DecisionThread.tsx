import { useState } from "react";

import { useCommentChoice } from "@/lib/hooks/use-comment-anchor.ts";
import { NeedsAttentionBadge } from "@/components/patterns/NeedsAttentionBadge.tsx";
import { CommentForm } from "@/components/patterns/comments/CommentForm.tsx";
import { CommentRow } from "@/components/patterns/comments/CommentRow.tsx";
import { DeleteCommentDialog } from "@/components/patterns/comments/DeleteCommentDialog.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useDecisionComments } from "@/integrations/decisions/comments.ts";

import type {
  DecisionComment,
  DecisionCommentWrite,
} from "@/integrations/decisions/comments.ts";

type Editor = { readonly body: string } & (
  | { readonly kind: "reply" }
  | { readonly kind: "edit"; readonly comment: DecisionComment }
);

interface DecisionThreadProps {
  readonly project: string;
  readonly root: DecisionComment;
  readonly hidden: boolean;
  readonly linkedReply?: DecisionComment | undefined;
  readonly user: string;
  readonly administrator: boolean;
  readonly writable: boolean;
  readonly busy: boolean;
  readonly write: (change: DecisionCommentWrite) => Promise<string | null>;
}

export function DecisionThread({
  project,
  root,
  hidden,
  linkedReply,
  user,
  administrator,
  writable,
  busy,
  write,
}: DecisionThreadProps) {
  const [expansion, setExpanded] = useCommentChoice<boolean>(linkedReply?.id);
  const expanded = expansion ?? linkedReply !== undefined;

  const [editor, setEditor] = useState<Editor | null>(null);
  const [sending, setSending] = useState<Editor | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<DecisionComment | null>(null);
  const replies = useDecisionComments(root.decisionId, root.id, expanded);
  const loaded = replies.data?.items ?? [];

  const rows =
    replies.data?.more &&
    linkedReply &&
    !loaded.some((item) => item.id === linkedReply.id)
      ? [...loaded, linkedReply]
      : loaded;

  function edit(comment: DecisionComment) {
    setError(null);
    setEditor({ kind: "edit", comment, body: comment.body });
  }

  function cancel() {
    setEditor(null);
    setError(null);
  }

  async function submit() {
    if (editor === null) return;

    const change: DecisionCommentWrite =
      editor.kind === "edit"
        ? { action: "edit", comment: editor.comment, body: editor.body }
        : { action: "add", body: editor.body, parent: root.id };

    setSending(editor);

    const refusal = await write(change);

    setSending(null);

    if (refusal !== null) {
      setError(refusal);

      return;
    }

    if (editor.kind === "reply") setExpanded(true);

    setEditor((current) => (current === editor ? null : current));
    setError(null);
  }

  async function remove() {
    if (deleting === null) return;

    const comment = deleting;

    setDeleting(null);
    setError(await write({ action: "delete", comment }));
  }

  function row(comment: DecisionComment) {
    const { author } = comment;
    const own = comment.authorUserId === user;

    return (
      <CommentRow
        comment={comment}
        author={{
          name: author.displayName,
          kind: author.kind,
          former: !author.available,
        }}
        badge={comment.needsAttention ? <NeedsAttentionBadge /> : null}
        onEdit={
          writable && own
            ? () => {
                edit(comment);
              }
            : null
        }
        onRemove={
          writable && (own || administrator)
            ? () => {
                setDeleting(comment);
              }
            : null
        }
      />
    );
  }

  return (
    <li hidden={hidden} className="flex min-w-0 flex-col gap-2">
      {row(root)}
      <div className="flex flex-wrap gap-1">
        {root.replyCount > 0 ? (
          <Button
            size="xs"
            type="button"
            variant="ghost"
            aria-expanded={expanded}
            onClick={() => {
              setExpanded(!expanded);
            }}
          >
            {expanded
              ? "Hide replies"
              : `Show ${String(root.replyCount)} replies`}
          </Button>
        ) : null}
        {writable && root.deletedAt === null ? (
          <Button
            size="xs"
            type="button"
            variant="ghost"
            onClick={() => {
              setError(null);
              setEditor({ kind: "reply", body: "" });
            }}
          >
            Reply
          </Button>
        ) : null}
      </div>
      {expanded ? (
        <ol className="ml-4 flex flex-col gap-2 border-l border-line pl-3">
          {rows.map((reply) => (
            <li key={reply.id}>{row(reply)}</li>
          ))}
          {replies.isPending ? (
            <li className="text-sm text-muted-foreground">Loading replies…</li>
          ) : null}
          {replies.isError ? (
            <li>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  void replies.refetch();
                }}
              >
                Retry replies
              </Button>
            </li>
          ) : null}
          {replies.data?.more ? (
            <li className="text-sm text-muted-foreground">
              Only the first 2,000 replies are shown.
            </li>
          ) : null}
        </ol>
      ) : null}
      {editor ? (
        <CommentForm
          project={project}
          label={editor.kind === "reply" ? "Reply to comment" : "Edit comment"}
          submitLabel={editor.kind === "reply" ? "Reply" : "Save"}
          value={editor.body}
          busy={busy}
          readOnly={sending === editor}
          notice={error}
          focusOnOpen
          onChange={(body) => {
            setEditor((current) =>
              current === null ? null : { ...current, body },
            );
          }}
          onCancel={cancel}
          onSubmit={() => {
            void submit();
          }}
        />
      ) : null}
      {editor === null && error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      <DeleteCommentDialog
        open={deleting !== null}
        busy={busy}
        onCancel={() => {
          setDeleting(null);
        }}
        onConfirm={() => {
          void remove();
        }}
      />
    </li>
  );
}
