import { useState } from "react";

import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { useArchiveDocument } from "@/integrations/documents/tree.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import { activePagesBelow } from "./page-tree.ts";

import type {
  ArchivedChildren,
  DocumentListItem,
} from "@/integrations/documents/types.ts";
import type { PageTreeState } from "./use-page-tree.ts";

interface ArchivePageDialogProps {
  readonly tree: PageTreeState;
  readonly page: DocumentListItem;
}

/** Where the pages directly below go. Deeper ones stay under their own page. */
function movesUp(count: number, deeper: boolean, above: string) {
  if (deeper)
    return count === 1
      ? `Its child page goes ${above}, with the pages below it.`
      : `Its ${String(count)} child pages go ${above}, with the pages below them.`;

  return count === 1
    ? `It goes ${above}.`
    : `They go ${above} and keep their order.`;
}

/**
 * Asks before a page is archived, and what becomes of the pages below it. If
 * someone adds the first of them meanwhile, the API refuses, the tree is read
 * again and the choice shows.
 */
export function ArchivePageDialog({ tree, page }: ArchivePageDialogProps) {
  const archive = useArchiveDocument();
  const [children, setChildren] = useState<ArchivedChildren>("moveUp");
  const error = archive.error && toApiError(archive.error);
  const below = activePagesBelow(tree.pages, page.id).length;
  const one = below === 1;
  const direct = tree.childrenOf(page.id).length;
  const parent = tree.findPage(page.parentId);
  const above = parent ? `under “${parent.title}”` : "to the top level";

  const choices = [
    {
      value: "moveUp",
      label: one ? "Move it up a level" : "Move them up a level",
      help: movesUp(direct, below > direct, above),
    },
    {
      value: "archive",
      label: one ? "Archive it too" : "Archive them too",
      help: one
        ? "You can unarchive it later."
        : "You can unarchive any of them later.",
    },
  ] as const;

  return (
    <ConfirmDialog
      open
      question={`Archive “${page.title}”?`}
      description={
        below > 0
          ? `It has ${String(below)} ${one ? "page" : "pages"} below it. What should happen to ${one ? "it" : "them"}?`
          : "Archiving makes this page read-only and moves it to Other documents."
      }
      cancel="Cancel"
      confirm="Archive page"
      busy={archive.isPending}
      onCancel={tree.handleClose}
      onConfirm={(event) => {
        // The question stays open, busy, until the write settles.
        event.preventDefault();
        archive.mutate(
          { documentId: page.id, children: below > 0 ? children : undefined },
          {
            onSuccess: () => {
              tree.handleDone(`“${page.title}” archived.`);
            },
          },
        );
      }}
      onCloseAutoFocus={tree.handleClosed}
    >
      {below > 0 ? (
        <fieldset className="flex flex-col gap-2.5 text-[13px]">
          <legend className="sr-only">Pages below it</legend>
          {choices.map(({ value, label, help }) => (
            <div key={value} className="flex items-start gap-2.5">
              <input
                id={`archive-children-${value}`}
                type="radio"
                name="archive-children"
                value={value}
                checked={children === value}
                aria-describedby={`archive-children-${value}-help`}
                className="mt-1 accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
                onChange={() => {
                  setChildren(value);
                }}
              />
              <div className="flex min-w-0 flex-col">
                <label
                  htmlFor={`archive-children-${value}`}
                  className="font-semibold"
                >
                  {label}
                </label>
                <p
                  id={`archive-children-${value}-help`}
                  className="text-xs wrap-anywhere text-muted-foreground"
                >
                  {help}
                </p>
              </div>
            </div>
          ))}
        </fieldset>
      ) : null}
      {error ? (
        <p role="alert" className="text-[13px] text-destructive">
          {error.fieldErrors["children"]
            ? "Someone added a page below it, so nothing was archived. Choose what should happen to it."
            : writeProblem(error, "document")}
        </p>
      ) : null}
    </ConfirmDialog>
  );
}
