import { useRef } from "react";

import { Panel } from "@/components/patterns/Panel.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Button } from "@/components/ui/button.tsx";

import { IssueEvidenceEntry } from "./IssueEvidenceEntry.tsx";
import { IssueEvidenceForm } from "./IssueEvidenceForm.tsx";

import type { IssueEvidence } from "@/integrations/issues/types.ts";
import type { ApiError } from "@/lib/api/errors.ts";

interface IssueEvidencePanelProps {
  readonly issueKey: string;
  readonly entries: readonly IssueEvidence[] | undefined;
  readonly canEdit: boolean;
  /** "new", an entry's ID, or null while all forms are closed. */
  readonly editor: string | null;
  readonly onEditorChange: (editor: string | null) => void;
  readonly refreshFailed: boolean;
  readonly loadError: ApiError | null;
  readonly onRetry: () => void;
}

/** The issue's evidence entries, their screenshots and the inline editor. */
export function IssueEvidencePanel({
  issueKey,
  entries,
  canEdit,
  editor,
  onEditorChange,
  refreshFailed,
  loadError,
  onRetry,
}: IssueEvidencePanelProps) {
  const addButton = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement>(null);

  function openForm(mode: string, button: HTMLButtonElement) {
    opener.current = button;
    onEditorChange(mode);
  }

  function closeForm() {
    onEditorChange(null);
    opener.current?.focus();
  }

  if (entries === undefined)
    return (
      <Panel title="Evidence">
        {loadError === null ? (
          <output className="text-[13px] text-muted-foreground">
            Loading evidence…
          </output>
        ) : (
          <ProblemState
            level={3}
            error={loadError}
            what="evidence"
            onRetry={onRetry}
          />
        )}
      </Panel>
    );

  return (
    <div id="issue-evidence" className="scroll-mt-20">
      <Panel title="Evidence" count={String(entries.length)}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-[13px] text-muted-foreground">
            What shows this issue was solved.
          </p>
          {canEdit ? (
            <Button
              ref={addButton}
              size="sm"
              variant="outline"
              disabled={editor !== null && editor !== "new"}
              aria-expanded={editor === "new"}
              onClick={(event) => {
                openForm("new", event.currentTarget);
              }}
            >
              Add evidence
            </Button>
          ) : null}
        </div>
        <RefreshNotice failed={refreshFailed} />
        {entries.length === 0 && editor === null ? (
          <p className="text-[13px] text-muted-foreground">No evidence yet.</p>
        ) : null}
        {entries.length > 0 ? (
          <div className="divide-y divide-line border-t border-line">
            {entries.map((entry) => (
              <IssueEvidenceEntry
                key={entry.id}
                issueKey={issueKey}
                entry={entry}
                canEdit={canEdit && entry.canEdit}
                editing={editor === entry.id}
                editorOpen={editor !== null}
                onEdit={(button) => {
                  openForm(entry.id, button);
                }}
                onClose={closeForm}
                onRemoved={() => {
                  if (document.activeElement === document.body)
                    addButton.current?.focus();
                }}
              />
            ))}
          </div>
        ) : null}
        {editor === "new" ? (
          <IssueEvidenceForm issueKey={issueKey} onClose={closeForm} />
        ) : null}
      </Panel>
    </div>
  );
}
