import { useState } from "react";

import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import {
  useArchiveDocument,
  useDocumentTree,
} from "@/integrations/documents/tree.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import { activePagesBelow } from "./page-tree.ts";

import type {
  ArchivedChildren,
  DocumentListItem,
} from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

interface ArchivePageDialogProps {
  readonly page: DocumentListItem;
  readonly project: Project;
  readonly onClose: () => void;
  readonly onDone: (announcement: string) => void;
  readonly onCloseAutoFocus: (event: Event) => void;
}

/** The two choices for the pages below, worded for one page or for more. */
function childChoices(one: boolean, above: string) {
  return [
    {
      value: "moveUp",
      label: one ? "Move it up a level" : "Move them up a level",
      help: one
        ? `It goes ${above}.`
        : `They go ${above} and keep their order.`,
    },
    {
      value: "archive",
      label: one ? "Archive it too" : "Archive them too",
      help: one
        ? "You can unarchive it later."
        : "You can unarchive any of them later.",
    },
  ] as const;
}

/**
 * Asks before a page is archived, and what becomes of the pages below it.
 * The tree is read when the dialog opens. If someone adds a child page
 * after that, the API refuses, the tree is read again and the choice shows.
 */
export function ArchivePageDialog({
  page,
  project,
  onClose,
  onDone,
  onCloseAutoFocus,
}: ArchivePageDialogProps) {
  const tree = useDocumentTree(project);
  const archive = useArchiveDocument();
  const [children, setChildren] = useState<ArchivedChildren>("moveUp");
  const error = archive.error && toApiError(archive.error);
  const refused = error?.fieldErrors["children"] !== undefined;

  // Until the tree is read, the row's own count says whether to ask.
  const below = tree.data && activePagesBelow(tree.data, page.id);
  const asks = refused || (below ?? page.childCount) > 0;
  const one = below === 1;
  const parent = tree.data?.find(({ id }) => id === page.parentId);

  const above =
    page.parentId === null
      ? "to the top level"
      : `under ${parent ? `“${parent.title}”` : "the page above it"}`;

  const pagesBelow = below ? `${String(below)} page${one ? "" : "s"}` : "pages";

  return (
    <ConfirmDialog
      open
      question={`Archive “${page.title}”?`}
      description={
        asks
          ? `It has ${pagesBelow} below it. What should happen to ${one ? "it" : "them"}?`
          : "Archiving makes this page read-only and moves it to Other documents."
      }
      cancel="Cancel"
      confirm="Archive page"
      busy={archive.isPending}
      onCancel={onClose}
      onConfirm={(event) => {
        // The question stays open, busy, until the write settles.
        event.preventDefault();
        archive.mutate(
          { documentId: page.id, children: asks ? children : undefined },
          {
            onSuccess: () => {
              onDone(`“${page.title}” archived.`);
            },
          },
        );
      }}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {asks ? (
        <fieldset className="flex flex-col gap-2.5 text-[13px]">
          <legend className="sr-only">Pages below it</legend>
          {childChoices(one, above).map(({ value, label, help }) => (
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
          {refused
            ? "Someone added a page below it, so nothing was archived. Choose what should happen to it."
            : writeProblem(error, "document")}
        </p>
      ) : null}
    </ConfirmDialog>
  );
}
