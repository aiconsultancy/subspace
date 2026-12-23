import { useState } from "react";

import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useDecisionComments } from "@/integrations/decisions/comments.ts";

import { DecisionCommentRow } from "./DecisionCommentRow.tsx";
import { DiscussionForm } from "./DiscussionForm.tsx";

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
  const [expansion, setExpansion] = useState<{
    target: string | undefined;
    shown: boolean;
  }>();

  const expanded =
    expansion?.target === linkedReply?.id && expansion?.shown !== undefined
      ? expansion.shown
      : linkedReply !== undefined;

  const setExpanded = (shown: boolean) => {
    setExpansion({ target: linkedReply?.id, shown });
  };

  const [editor, setEditor] = useState<Editor | null>(null);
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

    const refusal = await write(change);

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
    const own = comment.authorUserId === user;

    return (
      <DecisionCommentRow
        comment={comment}
        canEdit={writable && own}
        canRemove={writable && (own || administrator)}
        onEdit={() => {
          edit(comment);
        }}
        onRemove={() => {
          setDeleting(comment);
        }}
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
        <DiscussionForm
          project={project}
          label={editor.kind === "reply" ? "Reply to comment" : "Edit comment"}
          submit={editor.kind === "reply" ? "Reply" : "Save"}
          value={editor.body}
          busy={busy}
          notice={error}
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
      <ConfirmDialog
        open={deleting !== null}
        question="Delete comment?"
        description="The text will be removed. Replies to it stay in the discussion."
        cancel="Keep comment"
        confirm="Delete comment"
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
