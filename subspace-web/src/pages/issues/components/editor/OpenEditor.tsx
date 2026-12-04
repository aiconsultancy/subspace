import { useLayoutEffect } from "react";

import { Drawer } from "@/components/patterns/Drawer.tsx";

import { EditorFooter } from "./EditorFooter.tsx";
import { EditorProblemCallout } from "./EditorProblemCallout.tsx";
import { IssueEditorFields } from "./IssueEditorFields.tsx";
import { drawerTitle } from "./editor-mode.ts";
import { useEditorChoices } from "./use-editor-choices.ts";
import { useEditorForm } from "./use-editor-form.ts";
import { useEditorSave } from "./use-editor-save.ts";
import { useFieldFocus } from "./use-field-focus.ts";

import type { IssueEditorDrawerProps } from "./editor-mode.ts";

const formId = "issue-editor";

/** The open drawer; mounted on open so each opening starts afresh. */
export function OpenEditor({
  open,
  onOpenChange,
  mode,
  onSubmit,
  onReload,
  onChangedChange,
}: IssueEditorDrawerProps) {
  const edit = mode.kind === "edit";
  const { values, start, set, changed, restart } = useEditorForm(mode);

  const { register, focusField } = useFieldFocus(
    edit || start.values.projectId !== "" ? "title" : "projectId",
  );

  const choices = useEditorChoices(mode, values);

  const save = useEditorSave({
    edit,
    values,
    start,
    effective: { stateId: choices.stateId, assigneeId: choices.assigneeId },
    onSubmit,
    onReload,
    focusField,
    restart,
  });

  useLayoutEffect(() => {
    onChangedChange?.(changed);
  }, [changed, onChangedChange]);

  return (
    <Drawer
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      caption={choices.caption}
      title={drawerTitle(mode)}
      footer={
        <EditorFooter
          formId={formId}
          edit={edit}
          submitting={save.submitting}
          onCancel={() => {
            onOpenChange(false);
          }}
        />
      }
    >
      <form
        id={formId}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();

          if (!save.submitting) void save.submit();
        }}
      >
        {save.problem ? (
          <EditorProblemCallout
            problem={save.problem}
            loading={save.reloading}
            onLoad={() => {
              void save.loadTheirs();
            }}
          />
        ) : null}
        <IssueEditorFields
          values={values}
          set={set}
          errors={save.errors}
          register={register}
          projects={choices.projects}
          onProjectChange={(projectId) => {
            set("projectId", projectId);
            set("stateId", "");
            set("parentId", "");
          }}
          trackers={choices.trackers}
          states={choices.states}
          stateId={choices.stateId}
          people={choices.people}
          assigneeId={choices.assigneeId}
          priorities={choices.priorities}
          labels={choices.labels}
        />
      </form>
    </Drawer>
  );
}
