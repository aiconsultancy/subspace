import { useState } from "react";

import { OpenEditor } from "./OpenEditor.tsx";

import type { IssueEditorDrawerProps } from "./editor-mode.ts";

/**
 * The New issue and Edit drawers. Values live in a TanStack form; client
 * checks run on submit and focus the first field with an error; server
 * answers show in a callout and beside the fields. Closing a filled-in
 * draft asks first. Each opening starts afresh, and the drawer stays
 * mounted after closing so its close animation plays.
 */
export function IssueEditorDrawer({
  open,
  onOpenChange,
  mode,
  onSubmit,
  onReload,
  onCloseAutoFocus,
}: IssueEditorDrawerProps) {
  const [openings, setOpenings] = useState(0);
  const [wasOpen, setWasOpen] = useState(false);

  if (open !== wasOpen) {
    setWasOpen(open);

    if (open) setOpenings(openings + 1);
  }

  if (openings === 0) return null;

  return (
    <OpenEditor
      key={openings}
      open={open}
      onOpenChange={onOpenChange}
      mode={mode}
      onSubmit={onSubmit}
      onReload={onReload}
      onCloseAutoFocus={onCloseAutoFocus}
    />
  );
}
