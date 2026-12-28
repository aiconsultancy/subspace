import { cn } from "cn";

import { PencilButton } from "./PencilButton.tsx";
import { PropertyEditor } from "./PropertyEditor.tsx";
import { PropertyValue } from "./PropertyValue.tsx";
import { isPropertyField, rowLabel } from "./property-rows.ts";

import type { Row } from "./property-rows.ts";
import type { PropertyChoices } from "./use-property-choices.ts";
import type { PropertyEditorState } from "./use-property-editor.ts";
import type { PropertyField } from "@/pages/issues/properties.ts";
import type { IssueDetail } from "@/integrations/issues/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

export interface PropertyRowProps {
  readonly row: Row;
  readonly issue: IssueDetail;
  readonly project: Project | undefined;
  readonly editable: ReadonlySet<PropertyField>;
  readonly editor: PropertyEditorState;
  readonly choices: PropertyChoices;
}

/**
 * A label and its value. An editable row starts editing from its pencil,
 * a double-click on the value or F2 within it.
 */
export function PropertyRow({
  row,
  issue,
  project,
  editable,
  editor,
  choices,
}: PropertyRowProps) {
  const label = rowLabel(row.id);
  const field = isPropertyField(row.id) && editable.has(row.id) ? row.id : null;
  const editing = field !== null && editor.editing?.field === field;
  const busy = editor.editing !== null;

  const start = () => {
    if (field !== null) editor.start(field);
  };

  return (
    <div
      className={cn(
        "group grid grid-cols-[110px_minmax(0,1fr)] items-start gap-2 rounded-md px-1.5 py-1 pointer-coarse:items-center",
        field !== null && !busy && "hover:bg-hair",
      )}
    >
      <dt className="pt-1 text-muted-foreground">{label}</dt>
      {/* Double-click and F2 are shortcuts; the pencil button is the accessible way in. */}
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
      <dd
        className="min-w-0"
        onDoubleClick={() => {
          if (field === null || busy) return;

          globalThis.getSelection()?.removeAllRanges();
          start();
        }}
        onKeyDown={(event) => {
          if (event.key !== "F2" || field === null || busy) return;

          event.preventDefault();
          start();
        }}
      >
        {editing && editor.editing ? (
          <PropertyEditor
            field={field}
            issue={issue}
            editing={editor.editing}
            editor={editor}
            choices={choices}
          />
        ) : (
          <div className="flex min-h-7 items-start gap-1.5 pointer-coarse:items-center">
            <div className="min-w-0 flex-1 pt-1">
              <PropertyValue
                row={row}
                issue={issue}
                project={project}
                milestones={choices.milestones}
              />
            </div>
            {field === null ? null : (
              <PencilButton
                label={label}
                hidden={busy}
                focus={editor.returnTo === field}
                onFocused={editor.handleReturned}
                onClick={start}
              />
            )}
          </div>
        )}
      </dd>
    </div>
  );
}
