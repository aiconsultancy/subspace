import { cn } from "cn";

import { Button } from "@/components/ui/button.tsx";

import { addIds } from "./use-moving-focus.ts";

import type { useFileDrop } from "@/pages/issues/components/files/use-file-drop.ts";

/** An action without a handler is left out. While its part loads, the row says so. */
export interface IssueAddRowProps {
  readonly id: string | undefined;
  readonly canEdit: boolean;
  /** Takes files dropped on the row, whether or not it offers "Add files". */
  readonly drop: ReturnType<typeof useFileDrop>;
  /** Keeps the row without actions, for more files dropped on the same place. */
  readonly dropped: boolean;
  readonly evidenceLoading: boolean;
  readonly filesLoading: boolean;
  /** The form for the first evidence entry is open. */
  readonly evidenceOpen: boolean;
  readonly onAddDescription: (() => void) | undefined;
  readonly onAddEvidence: (() => void) | undefined;
  readonly onAddFiles: (() => void) | undefined;
  readonly onShowRemoved: (() => void) | undefined;
}

/**
 * One row of actions in place of an empty box for each part an issue does
 * not have. It takes no room once every part has something in it.
 */
export function IssueAddRow({
  id: rowId,
  canEdit,
  drop,
  dropped,
  evidenceLoading,
  filesLoading,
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
      loading: evidenceLoading ? "Loading evidence…" : undefined,
      act: onAddEvidence,
      expanded: evidenceOpen,
    },
    {
      id: addIds.files,
      label: "Add files",
      loading: filesLoading ? "Loading attachments…" : undefined,
      act: onAddFiles,
    },
    {
      id: addIds.removedFiles,
      label: "Show removed files",
      act: onShowRemoved,
      expanded: false,
    },
  ].filter(({ act, loading }) => (act ?? loading) !== undefined);

  const placeOnly = actions.length === 0;

  if (placeOnly && !dropped) return null;

  const hint = placeOnly ? "Files you drop here go to Attachments." : null;

  return (
    // Dropping files is a shortcut for "Add files", which the keyboard reaches.
    <div
      className={cn(
        "-m-2 rounded-lg p-2",
        drop.dragging &&
          "bg-primary/8 outline-1 outline-primary outline-dashed",
      )}
      onDragEnter={drop.handleDragEnter}
      onDragOver={drop.handleDragOver}
      onDragLeave={drop.handleDragLeave}
      onDrop={drop.handleDrop}
    >
      <fieldset
        id={rowId}
        aria-label={canEdit ? "Add to this issue" : undefined}
        className="flex min-w-0 scroll-mt-20 flex-wrap items-center gap-2"
      >
        {actions.map(({ id, label, loading, act, expanded }) =>
          loading === undefined ? (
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
          ) : (
            <output key={id} className="text-[13px] text-muted-foreground">
              {loading}
            </output>
          ),
        )}
        <p className="text-[13px] text-muted-foreground empty:hidden">
          {drop.dragging ? "Drop to add the files." : hint}
        </p>
      </fieldset>
    </div>
  );
}
