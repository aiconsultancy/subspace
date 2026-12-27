import { cn } from "cn";

import { Button } from "@/components/ui/button.tsx";

import { addIds } from "./use-moving-focus.ts";

type Action = (() => void) | undefined;

/** An action without a handler is left out. */
export interface IssueAddRowProps {
  readonly id: string | undefined;
  /** Files are being dragged over the page, which takes them. */
  readonly dragging: boolean;
  /** The form for the first evidence entry is open. */
  readonly evidenceOpen: boolean;
  readonly onAddDescription: Action;
  readonly onAddEvidence: Action;
  readonly onAddFiles: Action;
  readonly onShowRemoved: Action;
}

/**
 * One row of actions in place of an empty box for each part an issue does
 * not have. It takes no room once every part has something in it.
 */
export function IssueAddRow({
  id: rowId,
  dragging,
  evidenceOpen,
  onAddDescription,
  onAddEvidence,
  onAddFiles,
  onShowRemoved,
}: IssueAddRowProps) {
  const actions = [
    { id: addIds.description, label: "Add description", act: onAddDescription },
    {
      id: addIds.evidence,
      label: "Add evidence",
      act: onAddEvidence,
      expanded: evidenceOpen,
    },
    { id: addIds.files, label: "Add files", act: onAddFiles },
    {
      id: addIds.removedFiles,
      label: "Show removed files",
      act: onShowRemoved,
      expanded: false,
    },
  ];

  return (
    <fieldset
      id={rowId}
      aria-label="Add to this issue"
      className={cn(
        "flex min-w-0 scroll-mt-20 flex-wrap items-center gap-2 empty:hidden",
        dragging &&
          "rounded-lg border border-dashed border-primary bg-primary/8 px-4 py-3",
      )}
    >
      {actions.map(({ id, label, act, expanded }) =>
        act ? (
          <Button
            key={id}
            id={id}
            size="sm"
            variant={id === addIds.removedFiles ? "ghost" : "outline"}
            aria-expanded={expanded}
            onClick={act}
          >
            {label}
          </Button>
        ) : null,
      )}
      {dragging ? (
        <p className="text-[13px] text-muted-foreground">
          Drop to add the files.
        </p>
      ) : null}
    </fieldset>
  );
}
