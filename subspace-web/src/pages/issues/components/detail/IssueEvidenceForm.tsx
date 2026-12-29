import { useEffect, useId, useRef } from "react";

import { describedBy, invalidWith } from "@/components/patterns/field-aria.ts";
import { FormField } from "@/components/patterns/FormField.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input, Textarea } from "@/components/ui/input.tsx";
import {
  issueEvidenceFieldLimits,
  screenshotHint,
} from "@/integrations/issues/evidence-fields.ts";
import { AttachmentDropZone } from "@/pages/issues/components/files/AttachmentDropZone.tsx";
import { UploadList } from "@/pages/issues/components/files/UploadList.tsx";

import { IssueEvidencePullRequest } from "./IssueEvidencePullRequest.tsx";
import { useIssueEvidenceEditor } from "./use-issue-evidence-editor.ts";

import type { IssueEvidenceField } from "@/integrations/issues/evidence-fields.ts";
import type { IssueEvidenceDraftProps } from "./use-issue-evidence-editor.ts";

/** Creates or edits an entry, then sends its staged screenshots. */
export function IssueEvidenceForm(props: IssueEvidenceDraftProps) {
  const { issue, entry, onClose } = props;
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);

  const {
    dirty,
    errors,
    valueOf,
    change,
    submit,
    pending,
    blocked,
    orphaned,
    fieldsLocked,
    uncertain,
    files,
    problem,
    retryConflict,
  } = useIssueEvidenceEditor(props, form);

  const heading = entry === undefined ? "Add evidence" : "Edit evidence";
  const defaultAction = entry === undefined ? "Add evidence" : "Save";

  let action = defaultAction;

  if (uncertain) action = "Retry";
  else if (orphaned) action = "Add as new evidence";

  useEffect(() => {
    titleInput.current?.focus();
  }, []);

  const fieldId = (field: IssueEvidenceField) => `${id}-${field}`;

  const errorDescription = (field: IssueEvidenceField) =>
    describedBy(errors[field] && `${fieldId(field)}-error`);

  return (
    // Dropping files is a shortcut for the keyboard-accessible file picker.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <form
      ref={form}
      aria-labelledby={id}
      className="flex flex-col gap-3 rounded-lg border border-dashed border-line p-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();

        if (!pending) void submit();
      }}
      onDragEnter={files.drop.handleDragEnter}
      onDragOver={files.drop.handleDragOver}
      onDragLeave={files.drop.handleDragLeave}
      onDrop={files.drop.handleDrop}
    >
      <h4 id={id} className="text-sm font-semibold text-strong">
        {heading}
      </h4>
      {dirty ? (
        <p className="text-[13px] text-muted-foreground">
          Unsaved draft · Return in this tab to resume. Cancel discards it.
        </p>
      ) : null}
      {orphaned ? (
        <p role="alert" className="text-[13px] text-danger">
          This evidence was removed. Add it as new evidence to keep your notes
          and screenshots.
        </p>
      ) : null}
      {uncertain ? (
        <p role="alert" className="text-[13px] text-danger">
          This evidence may already be saved
        </p>
      ) : null}
      <fieldset
        disabled={pending || fieldsLocked}
        className="flex min-w-0 flex-col gap-3"
      >
        <FormField
          id={fieldId("title")}
          label="What does it show?"
          error={errors.title}
        >
          <Input
            ref={titleInput}
            id={fieldId("title")}
            required
            maxLength={issueEvidenceFieldLimits.title}
            value={valueOf("title")}
            aria-invalid={invalidWith(errors.title)}
            aria-describedby={errorDescription("title")}
            onChange={(event) => {
              change("title", event.target.value);
            }}
          />
        </FormField>
        <FormField id={fieldId("note")} label="Notes" error={errors.note}>
          <Textarea
            id={fieldId("note")}
            rows={3}
            maxLength={issueEvidenceFieldLimits.note}
            placeholder="How you checked it, or paste the output. Markdown."
            value={valueOf("note")}
            aria-invalid={invalidWith(errors.note)}
            aria-describedby={errorDescription("note")}
            onChange={(event) => {
              change("note", event.target.value);
            }}
          />
        </FormField>
        <AttachmentDropZone
          label="Add screenshots"
          hint={screenshotHint}
          dragging={files.drop.dragging}
          onFiles={files.handleFiles}
        />
        <UploadList
          label="Screenshots to add"
          entries={files.entries}
          onDismiss={files.handleRemove}
        />
      </fieldset>
      <div className="flex flex-wrap items-start gap-3">
        <fieldset
          disabled={pending || fieldsLocked}
          className="flex min-w-0 flex-wrap items-start gap-3"
        >
          <IssueEvidencePullRequest
            issueKey={issue.identifier}
            id={fieldId("pullRequestUrl")}
            value={valueOf("pullRequestUrl")}
            error={errors.pullRequestUrl}
            onChange={(value) => {
              change("pullRequestUrl", value);
            }}
          />
          <FormField
            id={fieldId("commitSha")}
            label="Commit"
            error={errors.commitSha}
            className="w-[120px] max-w-full"
          >
            <Input
              id={fieldId("commitSha")}
              className="font-mono"
              maxLength={issueEvidenceFieldLimits.commitSha}
              value={valueOf("commitSha")}
              aria-invalid={invalidWith(errors.commitSha)}
              aria-describedby={errorDescription("commitSha")}
              onChange={(event) => {
                change("commitSha", event.target.value);
              }}
            />
          </FormField>
        </fieldset>
        <div className="ml-auto flex flex-wrap justify-end gap-2 pt-[23px]">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={pending}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={pending || blocked}>
            {action}
          </Button>
        </div>
      </div>
      {problem ? (
        <p role="alert" className="text-[13px] text-danger">
          {problem}
        </p>
      ) : null}
      {retryConflict === undefined ? null : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="self-start"
          onClick={retryConflict}
        >
          Retry reading evidence
        </Button>
      )}
    </form>
  );
}
