import { OpenEditor } from "./OpenEditor.tsx";

import type { IssueEditorDrawerProps } from "./editor-mode.ts";

/**
 * The New issue and Edit drawers. Values live in a TanStack form; client
 * checks run on submit and focus the first field with an error; server
 * answers show in a callout and beside the fields. Closing never asks.
 */
export function IssueEditorDrawer({
  open,
  onOpenChange,
  mode,
  onSubmit,
  onReload,
  onChangedChange,
}: IssueEditorDrawerProps) {
  if (!open) return null;

  return (
    <OpenEditor
      open={open}
      onOpenChange={onOpenChange}
      mode={mode}
      onSubmit={onSubmit}
      onReload={onReload}
      onChangedChange={onChangedChange}
    />
  );
}
