import { panelClass } from "@/components/patterns/classes.ts";
import { Fragment, useEffect } from "react";

import { editableFields } from "@/pages/issues/properties.ts";

import { FollowBlock } from "./FollowBlock.tsx";
import { PropertyRow } from "./PropertyRow.tsx";
import { rowLabel, rowsFor } from "./property-rows.ts";
import { usePropertyChoices } from "./use-property-choices.ts";
import { usePropertyEditor } from "./use-property-editor.ts";

import type {
  IssueDetail,
  WorkflowState,
} from "@/integrations/issues/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

export interface PropertiesPanelProps {
  readonly issue: IssueDetail;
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
  project,
  states,
  canEdit,
  evidenceCount,
  onDirtyChange,
  onNotice,
}: PropertiesPanelProps) {
  const editable = editableFields(issue, project?.estimateScale, canEdit);
  const editor = usePropertyEditor(issue, editable);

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
    <aside
      aria-label="Properties"
      className={`${panelClass} sticky top-20 flex flex-col gap-3 max-[980px]:static`}
    >
      <h3 className="text-[15px] font-semibold text-strong">Properties</h3>
      {editor.lost === null ? null : (
        <output className="text-xs text-muted-foreground">
          {`${rowLabel(editor.lost)} can no longer be changed here, so your edit was discarded.`}
        </output>
      )}
      <dl className="flex flex-col text-[13px]">
        {rowsFor(issue, editable).map((row) => (
          <Fragment key={row}>
            <PropertyRow
              row={row}
              issue={issue}
              project={project}
              editable={editable}
              editor={editor}
              choices={choices}
            />
            {row === "parent" && evidenceCount !== undefined ? (
              <div className="grid grid-cols-[110px_minmax(0,1fr)] items-start gap-2 rounded-md px-1.5 py-1">
                <dt className="pt-1 text-muted-foreground">Evidence</dt>
                <dd className="min-h-7 pt-1">
                  {evidenceCount === 0 && !canEdit ? (
                    "0 items"
                  ) : (
                    <a
                      href="#issue-evidence"
                      className="text-primary underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
                    >
                      {`${evidenceCount} ${evidenceCount === 1 ? "item" : "items"}`}
                    </a>
                  )}
                </dd>
              </div>
            ) : null}
          </Fragment>
        ))}
      </dl>
      <FollowBlock issue={issue} onNotice={onNotice} />
    </aside>
  );
}
