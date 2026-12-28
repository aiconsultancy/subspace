import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { useServices } from "@/app/services-context.ts";

import { draftsFor, lostDraftAccess } from "./evidence-drafts.ts";

import type {
  EvidenceIssue,
  IssueEvidenceEditor,
  IssueEvidenceState,
} from "./use-issue-evidence-state.ts";

/** Restore only after checking the current issue and entry permissions. */
export function useRestoredEditor(
  issue: EvidenceIssue,
  canEdit: boolean,
  evidence: IssueEvidenceState,
) {
  const drafts = draftsFor(useServices());
  const [editor, setEditor] = useState<IssueEvidenceEditor | null>(null);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;

    return () => {
      mounted.current = false;
    };
  }, []);

  function changeEditor(next: IssueEvidenceEditor | null) {
    // A save from an earlier visit must not clear a newer draft.
    if (!mounted.current) return;

    if (next === null) {
      drafts.delete(issue.id);
      // At once: closing can bring back the button that the caller then focuses.
      flushSync(() => {
        setEditor(null);
      });
    } else setEditor(next);
  }

  const held = drafts.get(issue.id);
  const edit = editor?.kind === "edit" ? editor.entry : held?.entry;

  const ready = canEdit && evidence.status === "ready";

  const index = ready
    ? evidence.entries.findIndex((item) => item.id === edit?.id)
    : -1;

  const current = ready ? evidence.entries[index] : undefined;
  const available = ready && current?.canEdit !== false;

  const denied =
    evidence.status === "unsupported" ||
    (evidence.status === "ready" && !available) ||
    (evidence.status === "failed" && lostDraftAccess(evidence.error));

  useEffect(() => {
    if (denied) {
      drafts.delete(issue.id);

      // An access change must also forget the editor selection.
      // oxlint-disable-next-line react/set-state-in-effect
      if (editor) setEditor(null);

      return;
    }

    if (editor || !available || !held) return;
    // The existing panel checks a missing entry and offers recovery if removed.
    const entry = held.entry;

    setEditor(
      entry === undefined
        ? { kind: "new" }
        : {
            kind: "edit",
            entry,
            index: Math.max(index, 0),
            originalId: entry.id,
          },
    );
  }, [available, denied, drafts, editor, held, index, issue.id]);

  return { editor: available ? editor : null, changeEditor };
}
