import { Input, NativeSelect } from "@/components/ui/input.tsx";
import { Label } from "@/components/ui/label.tsx";
import { cn } from "cn";
import { useRef } from "react";

import { Button } from "@/components/ui/button.tsx";
import { tooManyLinks } from "@/pages/decisions/lifecycle.ts";
import {
  linkAnother,
  usePrimaryIssue,
} from "@/pages/decisions/use-primary-issue.ts";

import { EditorButtons } from "./EditorButtons.tsx";
import { FieldError } from "@/components/patterns/FieldError.tsx";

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
      <Label htmlFor="decision-primary-issue">Primary issue</Label>
      <NativeSelect
        ref={select}
        id="decision-primary-issue"
        value={primary.choice}
        disabled={primary.busy}
        aria-invalid={error !== null && !another ? true : undefined}
        aria-describedby={error !== null && !another ? errorId : undefined}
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
        {primary.canLink ? (
          <option value={linkAnother}>Link another issue…</option>
        ) : null}
      </NativeSelect>
      {primary.canLink ? null : (
        <p className="text-xs text-muted-foreground">{tooManyLinks}</p>
      )}
      {another ? (
        <>
          <Label htmlFor="decision-primary-key">Issue key</Label>
          <div className="flex gap-2">
            <Input
              ref={keyInput}
              id="decision-primary-key"
              placeholder={`For example ${decision.projectKey}-12`}
              autoComplete="off"
              value={primary.key}
              disabled={primary.busy}
              aria-invalid={error === null ? undefined : true}
              aria-describedby={
                error === null
                  ? "decision-primary-help"
                  : `decision-primary-help ${errorId}`
              }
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
          <p
            id="decision-primary-help"
            className="text-xs text-muted-foreground"
          >
            {`An issue in ${projectName}. Saving links it to this decision.`}
          </p>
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
        saving={primary.saving}
        loading={primary.finding}
        onCancel={onCancel}
      />
    </form>
  );
}
