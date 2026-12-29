import { RecordProperties } from "@/components/patterns/RecordProperties.tsx";
import { useEffect } from "react";

import { editableFields } from "@/pages/issues/properties.ts";

import { FollowBlock } from "./FollowBlock.tsx";
import { PropertyRow } from "./PropertyRow.tsx";
import { rowLabel, rowsFor, summaryOf } from "./property-rows.ts";
import { usePropertyChoices } from "./use-property-choices.ts";
import { usePropertyEditor } from "./use-property-editor.ts";

import type {
  IssueDetail,
  WorkflowState,
} from "@/integrations/issues/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

export interface PropertiesPanelProps {
  readonly issue: IssueDetail;
  readonly issueKey: string;
  readonly project: Project | undefined;
  readonly states: readonly WorkflowState[] | undefined;
  readonly canEdit: boolean;
  readonly evidenceCount?: number | undefined;
  /** Whether a property's draft differs from where it started, for the leave guard. */
  readonly onDirtyChange: (dirty: boolean) => void;
  /** A failed follow or unfollow, for the page's notice; null clears it. */
  readonly onNotice: (notice: string | null) => void;
}

/** The issue's properties, edited one at a time in place, and Follow. */
export function PropertiesPanel({
  issue,
  issueKey,
  project,
  states,
  canEdit,
  evidenceCount,
  onDirtyChange,
  onNotice,
}: PropertiesPanelProps) {
  const editable = editableFields(issue, project?.estimateScale, canEdit);
  const editor = usePropertyEditor(issue, issueKey, editable);

  const choices = usePropertyChoices(
    editor.editing?.field ?? null,
    issue,
    project,
    states,
  );

  useEffect(() => {
    onDirtyChange(editor.dirty);
  }, [editor.dirty, onDirtyChange]);

  useEffect(
    () => () => {
      onDirtyChange(false);
    },
    [onDirtyChange],
  );

  return (
    <RecordProperties
      label="Properties"
      summary={summaryOf(issue)}
      notice={
        editor.lost === null ? null : (
          <output className="block pt-3 text-xs text-muted-foreground">
            {`${rowLabel(editor.lost)} can no longer be changed here, so your edit was discarded.`}
          </output>
        )
      }
    >
      <div className="flex flex-col gap-3">
        <dl className="flex flex-col text-[13px]">
          {rowsFor(issue, editable, evidenceCount, canEdit).map((row) => (
            <PropertyRow
              key={row.id}
              row={row}
              issue={issue}
              project={project}
              editable={editable}
              editor={editor}
              choices={choices}
            />
          ))}
        </dl>
        <FollowBlock issue={issue} onNotice={onNotice} />
      </div>
    </RecordProperties>
  );
}
