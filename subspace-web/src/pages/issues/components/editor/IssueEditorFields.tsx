import { DescriptionField } from "./DescriptionField.tsx";
import { LabelsField } from "./LabelsField.tsx";
import { SelectField } from "./SelectField.tsx";
import { SummaryField } from "./SummaryField.tsx";
import { TitleField } from "./TitleField.tsx";
import { TypeField } from "./TypeField.tsx";

import type { EditorErrors, EditorValues } from "./editor-model.ts";
import type { Register, Setter } from "./editor-types.ts";
import type { Choice } from "@/pages/issues/choices.ts";
import type { Label } from "@/integrations/issues/types.ts";

export interface IssueEditorFieldsProps {
  readonly values: EditorValues;
  readonly fixedType: boolean;
  readonly set: Setter;
  readonly errors: EditorErrors;
  readonly register: Register;
  /** Project choices on create; null on edit, where the project is fixed. */
  readonly projects: readonly Choice[] | null;
  readonly onProjectChange: (projectId: string) => void;
  readonly trackers: readonly Choice[];
  readonly states: readonly Choice[];
  /** The state the select shows (the default until one is chosen). */
  readonly stateId: string;
  readonly people: readonly Choice[];
  /** The assignee the select shows (none when the project can't take them). */
  readonly assigneeId: string;
  readonly priorities: readonly Choice[];
  /** The label catalogue; the Labels field shows only when it has labels. */
  readonly labels: readonly Label[] | undefined;
}

/** The drawer's fields in order. Choosing Tracker hides Tracker and State. */
export function IssueEditorFields({
  values,
  fixedType,
  set,
  errors,
  register,
  projects,
  onProjectChange,
  trackers,
  states,
  stateId,
  people,
  assigneeId,
  priorities,
  labels,
}: IssueEditorFieldsProps) {
  const issue = values.type === "issue";

  return (
    <div className="flex flex-col gap-4">
      {projects === null ? null : (
        <SelectField
          field="projectId"
          label="Project"
          value={values.projectId}
          choices={projects}
          errors={errors}
          register={register}
          onChange={onProjectChange}
        />
      )}
      <TitleField
        value={values.title}
        errors={errors}
        register={register}
        onChange={(value) => {
          set("title", value);
        }}
      />
      <SummaryField
        value={values.summary}
        errors={errors}
        register={register}
        onChange={(value) => {
          set("summary", value);
        }}
      />
      <DescriptionField
        value={values.description}
        errors={errors}
        register={register}
        onChange={(value) => {
          set("description", value);
        }}
      />
      {fixedType ? null : (
        <TypeField
          value={values.type}
          errors={errors}
          register={register}
          onChange={(type) => {
            set("type", type);

            if (type === "tracker") set("parentId", "");
          }}
        />
      )}
      {issue ? (
        <SelectField
          field="parentId"
          label="Tracker"
          value={values.parentId}
          choices={trackers}
          errors={errors}
          register={register}
          onChange={(value) => {
            set("parentId", value);
          }}
        />
      ) : null}
      {issue ? (
        <SelectField
          field="stateId"
          label="State"
          value={stateId}
          choices={states}
          errors={errors}
          register={register}
          onChange={(value) => {
            set("stateId", value);
          }}
        />
      ) : null}
      <SelectField
        field="priority"
        label="Priority"
        value={values.priority}
        choices={priorities}
        errors={errors}
        register={register}
        onChange={(value) => {
          set("priority", value);
        }}
      />
      <SelectField
        field="assigneeId"
        label="Assignee"
        value={assigneeId}
        choices={people}
        errors={errors}
        register={register}
        onChange={(value) => {
          set("assigneeId", value);
        }}
      />
      {labels === undefined || labels.length === 0 ? null : (
        <LabelsField
          labels={labels}
          value={values.labelIds}
          errors={errors}
          register={register}
          onChange={(labelIds) => {
            set("labelIds", labelIds);
          }}
        />
      )}
    </div>
  );
}
