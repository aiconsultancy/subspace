import { NewIssueFiles } from "@/pages/issues/components/files/NewIssueFiles.tsx";
import { usePendingIssueFiles } from "@/pages/issues/components/files/use-pending-issue-files.ts";

import { EditorDrawerFrame } from "./EditorDrawerFrame.tsx";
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
 * A new issue can take files, sent once it is created. Closing a
 * filled-in draft, or one with files chosen, asks first.
 */
export function OpenEditor({
  open,
  onOpenChange,
  mode,
  onSubmit,
  onReload,
  onCloseAutoFocus,
}: IssueEditorDrawerProps) {
  const edit = mode.kind === "edit";
  const tracker = mode.kind === "create" && mode.tracker === true;
  const { values, start, set, filledIn, rebase } = useEditorForm(mode);

  const firstEmpty = start.values.projectId === "" ? "projectId" : "title";

  const { register, focusField } = useFieldFocus(
    mode.kind === "edit" ? mode.first : firstEmpty,
  );

  const choices = useEditorChoices(mode, values);
  const files = usePendingIssueFiles(open && !edit, { scope: "dialog" });

  const save = useEditorSave({
    edit,
    values,
    start,
    effective: { stateId: choices.stateId, assigneeId: choices.assigneeId },
    onSubmit: async (...saved) =>
      files.whileCreating(async (accepted) => onSubmit(...saved, accepted)),
    onReload,
    focusField,
    rebase,
  });

  const created = save.problem?.created === true;

  return (
    <EditorDrawerFrame
      open={open}
      onClose={() => {
        onOpenChange(false);
      }}
      onCloseAutoFocus={onCloseAutoFocus}
      dirty={
        open &&
        (filledIn || files.entries.length > 0) &&
        !save.submitting &&
        !created
      }
      caption={choices.caption}
      title={drawerTitle(mode)}
      formId={formId}
      question={
        edit
          ? "Discard your changes?"
          : `Discard this ${tracker ? "tracker" : "issue"}?`
      }
      submitLabel={submitLabel(save.submitting, mode)}
      submitting={save.submitting || created}
    >
      <form
        id={formId}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();

          if (!save.submitting && !created) void save.submit();
        }}
      >
        {/* Dropping files is a shortcut for "Add files", which the keyboard reaches. */}
        <div
          onDragEnter={files.drop.handleDragEnter}
          onDragOver={files.drop.handleDragOver}
          onDragLeave={files.drop.handleDragLeave}
          onDrop={files.drop.handleDrop}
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
            fixedType={tracker}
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
          {edit ? null : (
            <div className="mt-4">
              <NewIssueFiles
                entries={files.entries}
                dragging={files.drop.dragging}
                onFiles={files.handleFiles}
                onRemove={files.handleRemove}
                locked={files.locked}
              />
            </div>
          )}
        </div>
      </form>
    </EditorDrawerFrame>
  );
}
