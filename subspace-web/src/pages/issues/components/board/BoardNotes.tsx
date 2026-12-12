import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { HiddenNote } from "@/pages/issues/components/list/HiddenNote.tsx";

import { MoveNotice } from "./MoveNotice.tsx";

import type { MoveNotice as Notice } from "@/pages/issues/use-board-moves.ts";

export interface BoardNotesProps {
  readonly refreshFailed: boolean;
  readonly notice: Notice | null;
  readonly onDismiss: () => void;
  /** Read out after each move. */
  readonly announcement: string;
  readonly hiddenCount: number;
  readonly onShowSubIssues: () => void;
  /** What to say when no card shows, or null when some do. */
  readonly empty: string | null;
}

/** What the board says above its columns: refresh and move failures, hidden sub-issues, nothing to show. */
export function BoardNotes({
  refreshFailed,
  notice,
  onDismiss,
  announcement,
  hiddenCount,
  onShowSubIssues,
  empty,
}: BoardNotesProps) {
  return (
    <>
      <RefreshNotice failed={refreshFailed} />
      {notice ? <MoveNotice notice={notice} onDismiss={onDismiss} /> : null}
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
      {hiddenCount > 0 ? (
        <HiddenNote count={hiddenCount} onShow={onShowSubIssues} />
      ) : null}
      {empty === null ? null : (
        <output className="text-[13px] text-muted-foreground">{empty}</output>
      )}
    </>
  );
}
