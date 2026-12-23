import { ChevronRight } from "lucide-react";
import { useState } from "react";

import {
  useCommentChoice,
  useTargetComment,
} from "@/lib/hooks/use-comment-anchor.ts";

import type { ReactElement } from "react";
import type { DecisionComment } from "@/integrations/decisions/comments.ts";
import type { Comment } from "@/integrations/issues/types.ts";

type Root = Comment | DecisionComment;

interface CommentRunsProps<T> {
  readonly items: readonly T[];
  readonly root: (item: T) => Root;
  readonly replies?: (item: T) => readonly Comment[];
  readonly visible: (item: T) => boolean;
  readonly renderThread: (item: T, hidden: boolean) => ReactElement;
  readonly className: string;
}

const authorOf = (root: Root) =>
  "actualAuthor" in root ? root.actualAuthor : root.author;

// Older servers omit needsAttention. Only an explicit false confirms a routine post.
const noAttention = (value: boolean | undefined) => value === false;

function routine(root: Root, replies: readonly Comment[] = []) {
  if (
    authorOf(root).kind !== "agent" ||
    root.kind !== "update" ||
    !noAttention(root.needsAttention) ||
    root.deletedAt !== null ||
    root.replyCount !== replies.length ||
    replies.some((reply) => !routine(reply)) ||
    root.mentions.length > 0
  )
    return false;

  return (
    !("actualAuthor" in root) ||
    (root.hasReplies === replies.length > 0 &&
      !root.resolved &&
      root.media.length === 0 &&
      root.relayedCrew === null)
  );
}

/** Hidden questions and status threads still separate neighbouring runs. */
function runs<T>({ items, root, replies, visible }: CommentRunsProps<T>) {
  const groups: { updates: boolean; items: T[] }[] = [];

  for (const item of items) {
    const updates = routine(root(item), replies?.(item));
    const previous = groups.at(-1);

    if (updates && previous?.updates) previous.items.push(item);
    else groups.push({ updates, items: [item] });
  }

  return groups.filter((group) => group.items.some(visible));
}

function summary(roots: readonly Root[]) {
  const authors = new Set(roots.map((item) => authorOf(item).userId));

  let latest = roots[0];

  if (!latest) throw new Error("Missing routine update");

  for (const item of roots) {
    const time = item.editedAt ?? item.createdAt;
    const previous = latest.editedAt ?? latest.createdAt;

    if (time > previous || (time === previous && item.id > latest.id))
      latest = item;
  }

  const title =
    roots.length === 1
      ? "1 routine update"
      : `${String(roots.length)} routine updates`;

  const by =
    authors.size === 1
      ? authorOf(latest).displayName
      : `${String(authors.size)} agents`;

  return { title: `${title} from ${by}`, preview: latest.body.slice(0, 160) };
}

/** Keep thread rows mounted and keyed across changes so a draft survives a collapsed run. */
export function CommentRuns<T>(props: CommentRunsProps<T>) {
  const { root, renderThread, className } = props;
  const target = useTargetComment();
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [dismissed, setDismissed] = useCommentChoice<boolean>(target);

  return (
    <ol className={className}>
      {runs(props).flatMap(({ updates, items }) => {
        if (!updates) return items.map((item) => renderThread(item, false));

        const roots = items.flatMap((item) => [
          root(item),
          ...(props.replies?.(item) ?? []),
        ]);

        const { title, preview } = summary(roots);
        const ids = roots.map((item) => item.id);
        const linked = target !== undefined && ids.includes(target);

        const expanded =
          (linked && !dismissed) || ids.some((id) => opened.has(id));

        const toggle = () => {
          if (linked) setDismissed(expanded);

          setOpened((previous) => {
            const next = new Set(previous);

            for (const id of ids) {
              if (expanded) next.delete(id);
              else next.add(id);
            }

            return next;
          });
        };

        return [
          <li key={`updates-${ids[0]}`} className="min-w-0 py-2">
            <button
              type="button"
              aria-expanded={expanded}
              onClick={toggle}
              className="flex w-full items-center gap-2 rounded-md border border-line bg-muted px-3 py-2 text-left text-[13px] hover:bg-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
            >
              <ChevronRight
                className={
                  expanded ? "size-4 shrink-0 rotate-90" : "size-4 shrink-0"
                }
                aria-hidden
              />
              <span className="min-w-0">
                <strong className="block font-semibold text-strong">
                  {title}
                </strong>
                <span className="block truncate text-muted-foreground">
                  {preview}
                </span>
              </span>
            </button>
          </li>,
          ...items.map((item) => renderThread(item, !expanded)),
        ];
      })}
    </ol>
  );
}
