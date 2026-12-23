import type { Thread } from "@/integrations/issues/api.ts";

export function StatusSummary({ thread }: { readonly thread: Thread }) {
  const { root, replies } = thread;

  const attention = replies.filter(
    (reply) =>
      reply.deletedAt === null &&
      (reply.kind === "comment" ||
        reply.needsAttention ||
        reply.actualAuthor.kind === "human"),
  ).length;

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
      <span>
        {String(root.replyCount)} {root.replyCount === 1 ? "reply" : "replies"}
      </span>
      <span
        className={
          attention > 0 ? "font-medium text-warning" : "text-muted-foreground"
        }
      >
        Needs attention · {String(attention)}
        {root.replyCount > replies.length ? "+" : ""}
      </span>
    </div>
  );
}
