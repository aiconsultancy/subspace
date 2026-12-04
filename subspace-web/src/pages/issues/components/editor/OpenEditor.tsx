import { Drawer } from "@/components/patterns/Drawer.tsx";
import { FormFooter } from "@/components/patterns/FormFooter.tsx";
import { useDiscardGuard } from "@/components/patterns/use-discard-guard.ts";

import { EditorProblemCallout } from "./EditorProblemCallout.tsx";
import { IssueEditorFields } from "./IssueEditorFields.tsx";
import { drawerTitle, submitLabel } from "./editor-mode.ts";
import { useEditorChoices } from "./use-editor-choices.ts";
import { useEditorForm } from "./use-editor-form.ts";
import { useEditorSave } from "./use-editor-save.ts";
import { useFieldFocus } from "./use-field-focus.ts";

import type { IssueEditorDrawerProps } from "./editor-mode.ts";

const formId = "issue-editor";

/**
 * The drawer, mounted afresh for each opening (see `IssueEditorDrawer`).
 * Closing a filled-in draft asks first.
 */
export function OpenEditor({
  open,
  onOpenChange,
  mode,
  onSubmit,
  onReload,
}: IssueEditorDrawerProps) {
  const edit = mode.kind === "edit";
  const { values, start, set, filledIn, rebase } = useEditorForm(mode);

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
    rebase,
  });

  const guard = useDiscardGuard({
    dirty: open && filledIn && !save.submitting,
    onClose: () => {
      onOpenChange(false);
    },
  });

  return (
    <Drawer
      open={open}
      onOpenChange={(next) => {
        if (!next) guard.handleClose();
      }}
      size="lg"
      caption={choices.caption}
      title={drawerTitle(mode)}
      footer={
        <FormFooter
          formId={formId}
          guard={guard}
          question={edit ? "Discard your changes?" : "Discard this issue?"}
          submitLabel={submitLabel(save.submitting, edit)}
          submitting={save.submitting}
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
