import { useEffect, useId, useRef } from "react";

import { describedBy, invalidWith } from "@/components/patterns/field-aria.ts";
import { FormField } from "@/components/patterns/FormField.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input, Textarea } from "@/components/ui/input.tsx";
import { AttachmentDropZone } from "@/pages/issues/components/files/AttachmentDropZone.tsx";
import { UploadList } from "@/pages/issues/components/files/UploadList.tsx";

import { IssueEvidencePullRequest } from "./IssueEvidencePullRequest.tsx";
import {
  screenshotHint,
  useIssueEvidenceEditor,
} from "./use-issue-evidence-editor.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";
import type { IssueEvidenceField } from "./use-issue-evidence-editor.ts";

interface IssueEvidenceFormProps {
  readonly issueKey: string;
  readonly entry?: IssueEvidence;
  readonly onClose: () => void;
}

/** Creates or edits an entry, then sends its staged screenshots. */
export function IssueEvidenceForm({
  issueKey,
  entry,
  onClose,
}: IssueEvidenceFormProps) {
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);

  const { errors, valueOf, change, submit, pending, files, problem } =
    useIssueEvidenceEditor(issueKey, entry, form, onClose);

  const heading = entry === undefined ? "Add evidence" : "Edit evidence";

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
      <fieldset disabled={pending} className="flex min-w-0 flex-col gap-3">
        <FormField
          id={fieldId("title")}
          label="What does it show?"
          error={errors.title}
        >
          <Input
            ref={titleInput}
            id={fieldId("title")}
            required
            maxLength={200}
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
            maxLength={10_000}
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
        <div className="flex flex-wrap items-start gap-3">
          <IssueEvidencePullRequest
            issueKey={issueKey}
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
              maxLength={64}
              value={valueOf("commitSha")}
              aria-invalid={invalidWith(errors.commitSha)}
              aria-describedby={errorDescription("commitSha")}
              onChange={(event) => {
                change("commitSha", event.target.value);
              }}
            />
          </FormField>
          <div className="ml-auto flex flex-wrap justify-end gap-2 pt-[23px]">
            <Button type="button" size="sm" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" size="sm">
              {entry === undefined ? "Add evidence" : "Save"}
            </Button>
          </div>
        </div>
        {problem ? (
          <p role="alert" className="text-[13px] text-danger">
            {problem}
          </p>
        ) : null}
      </fieldset>
    </form>
  );
}
