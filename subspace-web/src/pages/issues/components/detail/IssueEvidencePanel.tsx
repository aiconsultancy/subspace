import { useRef, useState } from "react";

import { Panel } from "@/components/patterns/Panel.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useIssuePullRequests } from "@/integrations/issues/queries.ts";

import { IssueEvidenceEntry } from "./IssueEvidenceEntry.tsx";
import { IssueEvidenceEntryRemoval } from "./IssueEvidenceEntryRemoval.tsx";
import { IssueEvidenceForm } from "./IssueEvidenceForm.tsx";

import type { EntryConfirmation } from "./IssueEvidenceEntryRemoval.tsx";
import type { IssueEvidenceState } from "./use-issue-evidence-state.ts";

export type IssueEvidenceEditor =
  | { readonly kind: "new" }
  | { readonly kind: "edit"; readonly id: string };

interface IssueEvidencePanelProps {
  readonly issueKey: string;
  readonly evidence: Exclude<
    IssueEvidenceState,
    { readonly status: "unsupported" }
  >;
  readonly canEdit: boolean;
  readonly editor: IssueEvidenceEditor | null;
  readonly onEditorChange: (editor: IssueEvidenceEditor | null) => void;
}

/** The issue's evidence entries, their screenshots and the inline editor. */
export function IssueEvidencePanel({
  issueKey,
  evidence,
  canEdit,
  editor,
  onEditorChange,
}: IssueEvidencePanelProps) {
  const addButton = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement>(null);

  const [confirmation, setConfirmation] = useState<EntryConfirmation | null>(
    null,
  );

  const { data: linked } = useIssuePullRequests(
    issueKey,
    evidence.status === "ready" &&
      evidence.entries.some(({ pullRequestUrl }) => pullRequestUrl !== null),
  );

  function openForm(mode: IssueEvidenceEditor, button: HTMLButtonElement) {
    opener.current = button;
    onEditorChange(mode);
  }

  function closeForm() {
    onEditorChange(null);
    opener.current?.focus();
  }

  function closeConfirmation() {
    if (confirmation !== null)
      setConfirmation({ ...confirmation, open: false });
  }

  switch (evidence.status) {
    case "loading": {
      return (
        <Panel title="Evidence">
          <output className="text-[13px] text-muted-foreground">
            Loading evidence…
          </output>
        </Panel>
      );
    }

    case "failed": {
      const { retry: handleRetry } = evidence;

      return (
        <Panel title="Evidence">
          <ProblemState
            level={3}
            error={evidence.error}
            what="evidence"
            onRetry={handleRetry}
            actions={
              evidence.error.kind === "forbidden" ? (
                <Button size="sm" variant="outline" onClick={handleRetry}>
                  Try again
                </Button>
              ) : undefined
            }
          />
        </Panel>
      );
    }

    case "ready": {
      break;
    }
  }

  const { entries, refreshFailed } = evidence;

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
              disabled={editor?.kind === "edit"}
              aria-expanded={editor?.kind === "new"}
              onClick={(event) => {
                openForm({ kind: "new" }, event.currentTarget);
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
                linkedPull={linked?.find(
                  ({ url }) => url === entry.pullRequestUrl,
                )}
                editing={editor?.kind === "edit" && editor.id === entry.id}
                editorOpen={editor !== null}
                onEdit={(button) => {
                  openForm({ kind: "edit", id: entry.id }, button);
                }}
                onClose={closeForm}
                onRemove={(button) => {
                  setConfirmation({ entry, opener: button, open: true });
                }}
              />
            ))}
          </div>
        ) : null}
        {editor?.kind === "new" ? (
          <IssueEvidenceForm issueKey={issueKey} onClose={closeForm} />
        ) : null}
        <IssueEvidenceEntryRemoval
          issueKey={issueKey}
          selection={confirmation}
          canEdit={canEdit}
          fallback={addButton}
          onClose={closeConfirmation}
        />
      </Panel>
    </div>
  );
}
