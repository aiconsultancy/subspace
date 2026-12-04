import { cn } from "cn";
import { useRef } from "react";

import {
  describedBy,
  inputClass,
  labelClass,
} from "@/pages/decisions/field-styles.ts";
import { Button } from "@/components/ui/button.tsx";
import {
  linkAnother,
  usePrimaryIssue,
} from "@/pages/decisions/use-primary-issue.ts";

import { EditorButtons } from "./EditorButtons.tsx";
import { FieldError } from "./FieldError.tsx";
import { FieldHelp } from "./FieldHelp.tsx";

import type { EditorProps } from "@/pages/decisions/use-editor.ts";

export interface PrimaryIssueEditorProps extends EditorProps {
  readonly projectName: string;
}

/** Set primary issue: choose a linked issue, or find another by its key. */
export function PrimaryIssueEditor(props: PrimaryIssueEditorProps) {
  const { decision, projectName, onCancel } = props;
  const select = useRef<HTMLSelectElement>(null);
  const keyInput = useRef<HTMLInputElement>(null);
  const primary = usePrimaryIssue(props, projectName, select, keyInput);
  const { editor } = primary;
  const another = primary.choice === linkAnother;
  const errorId = "decision-primary-error";
  const error = editor.fieldError;

  return (
    <form
      noValidate
      aria-busy={primary.busy}
      className="flex flex-col gap-2.5"
      onSubmit={(event) => {
        event.preventDefault();
        void primary.save();
      }}
    >
      <label htmlFor="decision-primary-issue" className={labelClass}>
        Primary issue
      </label>
      <select
        ref={select}
        id="decision-primary-issue"
        className={inputClass}
        value={primary.choice}
        disabled={primary.busy}
        aria-invalid={error !== null && !another ? true : undefined}
        aria-describedby={describedBy(error !== null && !another && errorId)}
        onChange={(event) => {
          primary.choose(event.target.value);
        }}
      >
        <option value="" disabled>
          Choose an issue
        </option>
        {primary.candidates.map((issue) => (
          <option key={issue.id} value={issue.id}>
            {`${issue.identifier} · ${issue.title}`}
          </option>
        ))}
        <option value={linkAnother}>Link another issue…</option>
      </select>
      {another ? (
        <>
          <label htmlFor="decision-primary-key" className={labelClass}>
            Issue key
          </label>
          <div className="flex gap-2">
            <input
              ref={keyInput}
              id="decision-primary-key"
              className={inputClass}
              placeholder={`For example ${decision.projectKey}-12`}
              autoComplete="off"
              value={primary.key}
              disabled={primary.busy}
              aria-invalid={error === null ? undefined : true}
              aria-describedby={describedBy(
                "decision-primary-help",
                error !== null && errorId,
              )}
              onChange={(event) => {
                primary.type(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void primary.find();
                }
              }}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={primary.busy}
              onClick={() => {
                void primary.find();
              }}
            >
              {primary.finding ? "Finding…" : "Find"}
            </Button>
          </div>
          <FieldHelp id="decision-primary-help">
            {`An issue in ${projectName}. Saving links it to this decision.`}
          </FieldHelp>
        </>
      ) : null}
      <output
        className={cn(
          "block",
          "text-[13px] text-muted-foreground",
          primary.status === "" && "sr-only",
        )}
      >
        {primary.status}
      </output>
      {error === null ? null : <FieldError id={errorId}>{error}</FieldError>}
      {editor.formError === null ? null : (
        <p role="alert" className="text-[13px] text-danger">
          {editor.formError}
        </p>
      )}
      <EditorButtons
        save={primary.saving ? "Saving…" : "Save primary issue"}
        disabled={primary.busy}
        onCancel={onCancel}
      />
    </form>
  );
}
