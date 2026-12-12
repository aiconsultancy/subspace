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
import type {
  IssueEvidenceEditor,
  IssueEvidenceState,
} from "./use-issue-evidence-state.ts";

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
  const heading = useRef<HTMLHeadingElement>(null);
  const entryHeadings = useRef(new Map<string, HTMLHeadingElement>());

  const [confirmation, setConfirmation] = useState<EntryConfirmation | null>(
    null,
  );

  const [orphanedEditor, setOrphanedEditor] = useState<IssueEvidenceEditor>();

  const { data: linked } = useIssuePullRequests(
    issueKey,
    evidence.status === "ready" &&
      evidence.entries.some(({ pullRequestUrl }) => pullRequestUrl !== null),
  );

  function openForm(mode: IssueEvidenceEditor, button: HTMLButtonElement) {
    opener.current = button;
    onEditorChange(mode);
  }

  function focusPanel() {
    const add = addButton.current;

    (add?.disabled === false ? add : heading.current)?.focus();
  }

  function closeForm() {
    onEditorChange(null);

    if (opener.current?.isConnected) opener.current.focus();
    else focusPanel();
  }

  switch (evidence.status) {
    case "loading": {
      return (
        <Panel title="Evidence" headingRef={heading}>
          <output className="text-[13px] text-muted-foreground">
            Loading evidence…
          </output>
        </Panel>
      );
    }

    case "failed": {
      const { retry: handleRetry } = evidence;

      return (
        <Panel title="Evidence" headingRef={heading}>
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

  const { entries, more, refreshFailed, wasRemoved } = evidence;
  const edited = editor?.kind === "edit" ? editor : undefined;

  // Keep the keyed form in place if a refresh no longer lists its entry.
  const missing =
    edited !== undefined && !entries.some(({ id }) => id === edited.entry.id);

  const orphaned =
    edited !== undefined &&
    (orphanedEditor === edited ||
      (missing && !more && wasRemoved(edited.entry)));

  const confirmedOrphan = orphaned ? edited : undefined;

  if (orphanedEditor !== confirmedOrphan) setOrphanedEditor(confirmedOrphan);

  const rows = missing
    ? entries.toSpliced(edited.index, 0, edited.entry)
    : entries;

  function confirmRemoval(
    button: HTMLButtonElement,
    entry: EntryConfirmation["entry"],
  ) {
    const index = entries.findIndex(({ id }) => id === entry.id);

    if (index === -1) return;

    const neighbours = [
      ...entries.slice(index + 1),
      ...entries.slice(0, index).toReversed(),
    ].map(({ id }) => entryHeadings.current.get(id));

    setConfirmation({ entry, opener: button, neighbours, status: "open" });
  }

  return (
    <div id="issue-evidence" className="scroll-mt-20">
      <Panel
        title="Evidence"
        headingRef={heading}
        count={String(entries.length)}
      >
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
        {rows.length > 0 ? (
          <div className="divide-y divide-line border-t border-line">
            {rows.map((entry, index) => {
              const editing = edited?.entry.id === entry.id;

              // Keep the draft mounted when recovery changes the entry ID.
              let rowKey = entry.id;

              if (editing) rowKey = edited.originalId;
              else if (entry.id === edited?.originalId)
                rowKey = `previous-${entry.id}`;

              return (
                <IssueEvidenceEntry
                  key={rowKey}
                  issueKey={issueKey}
                  entry={entry}
                  canEdit={canEdit && entry.canEdit}
                  orphaned={editing && orphaned}
                  linkedPull={linked?.find(
                    ({ url }) => url === entry.pullRequestUrl,
                  )}
                  editing={editing}
                  editorOpen={editor !== null}
                  onHeading={(node) => {
                    if (node === null) entryHeadings.current.delete(entry.id);
                    else entryHeadings.current.set(entry.id, node);
                  }}
                  onEdit={(button) => {
                    openForm(
                      { kind: "edit", entry, index, originalId: entry.id },
                      button,
                    );
                  }}
                  onRecover={(recovered) => {
                    if (editing)
                      onEditorChange({ ...edited, entry: recovered });
                  }}
                  onClose={closeForm}
                  onRemove={(button) => {
                    confirmRemoval(button, entry);
                  }}
                />
              );
            })}
          </div>
        ) : null}
        {editor?.kind === "new" ? (
          <IssueEvidenceForm issueKey={issueKey} onClose={closeForm} />
        ) : null}
        <IssueEvidenceEntryRemoval
          issueKey={issueKey}
          selection={confirmation}
          present={entries.some(({ id }) => id === confirmation?.entry.id)}
          canEdit={canEdit}
          fallback={focusPanel}
          onSelectionChange={setConfirmation}
        />
      </Panel>
    </div>
  );
}
