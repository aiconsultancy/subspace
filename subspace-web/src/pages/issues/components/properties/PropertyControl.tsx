import { properties } from "@/integrations/issues/properties.ts";

import { DateControl } from "./DateControl.tsx";
import { LabelsControl } from "./LabelsControl.tsx";
import { SelectControl } from "./SelectControl.tsx";
import { SwitchControl } from "./SwitchControl.tsx";

import type { PropertyChoices } from "./use-property-choices.ts";
import type { PropertyEditorState } from "./use-property-editor.ts";
import type { Draft, PropertyField } from "@/integrations/issues/properties.ts";
import type { IssueDetail } from "@/integrations/issues/types.ts";

export interface PropertyControlProps {
  readonly field: PropertyField;
  readonly issue: IssueDetail;
  readonly editing: NonNullable<PropertyEditorState["editing"]>;
  /** The error's id, for `aria-describedby`. */
  readonly errorId: string;
  readonly choices: PropertyChoices;
  readonly onChange: (draft: Draft) => void;
}

/** The control a property is edited with: a select, labels, a date or a switch. */
export function PropertyControl({
  field,
  issue,
  editing,
  errorId,
  choices,
  onChange,
}: PropertyControlProps) {
  const { label, control } = properties[field];
  const { draft, saving, attempt } = editing;
  const describedBy = editing.error === null ? undefined : errorId;

  switch (control) {
    case "labels": {
      return (
        <LabelsControl
          catalogue={choices.labels}
          issueLabels={issue.labels}
          value={Array.isArray(draft) ? draft : []}
          disabled={saving}
          focusKey={attempt}
          describedBy={describedBy}
          onChange={onChange}
        />
      );
    }

    case "date": {
      return (
        <DateControl
          value={typeof draft === "string" ? draft : ""}
          disabled={saving}
          focusKey={attempt}
          describedBy={describedBy}
          onChange={onChange}
        />
      );
    }

    case "switch": {
      return (
        <SwitchControl
          label={label}
          value={draft === true}
          disabled={saving}
          focusKey={attempt}
          describedBy={describedBy}
          onChange={onChange}
        />
      );
    }

    default: {
      return (
        <SelectControl
          label={label}
          value={typeof draft === "string" ? draft : ""}
          choices={choices.choices(field)}
          disabled={saving}
          focusKey={attempt}
          describedBy={describedBy}
          onChange={onChange}
        />
      );
    }
  }
}
