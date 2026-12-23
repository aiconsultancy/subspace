import { useRef, useState } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { FormField } from "@/components/patterns/FormField.tsx";
import { Button } from "@/components/ui/button.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";
import {
  useChangeEstimates,
  useEstimatePreview,
} from "@/integrations/projects/estimates.ts";

import { describeChanges, names, scaleError } from "./estimate-labels.ts";

import type { Scale } from "./estimate-labels.ts";
import type { Project } from "@/integrations/projects/types.ts";

export function EstimateEditor({ project }: { readonly project: Project }) {
  const changeButton = useRef<HTMLButtonElement>(null);
  const select = useRef<HTMLSelectElement>(null);
  const [choice, setChoice] = useState<Scale>();
  const scale = choice ?? project.estimateScale;
  const preview = useEstimatePreview(project, scale);
  const write = useChangeEstimates(project.key);
  const [confirmation, setConfirmation] = useState<string>();
  const changing = scale !== project.estimateScale;

  const ready =
    changing &&
    preview.isSuccess &&
    !preview.isFetching &&
    preview.data.scale === scale;

  const summary = ready
    ? describeChanges(preview.data, project.estimateScale)
    : "";

  // A refresh that changes either the project or the preview needs a new confirmation.
  const signature = JSON.stringify([
    project.version,
    scale,
    preview.dataUpdatedAt,
  ]);

  const saving = write.isPending;

  return (
    <>
      <FormField
        id="estimate-scale"
        label="Estimate scale"
        help={`Current scale: ${names[project.estimateScale]}`}
      >
        <NativeSelect
          ref={select}
          id="estimate-scale"
          aria-describedby="estimate-scale-help"
          disabled={saving}
          value={scale}
          onChange={(event) => {
            const value = event.currentTarget.value;

            const selected = Object.keys(names).find(
              (key): key is Scale => key === value,
            );

            setChoice(selected);
            write.reset();
            setConfirmation(undefined);
          }}
        >
          {Object.entries(names).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </NativeSelect>
      </FormField>
      {changing && preview.isError ? (
        <Callout tone="error">
          Could not preview the estimate changes.{" "}
          <Button
            size="sm"
            variant="link"
            onClick={() => {
              void preview.refetch();
            }}
          >
            Try again
          </Button>
        </Callout>
      ) : null}
      <output className="text-sm text-muted-foreground">
        {preview.isFetching ? "Checking estimates…" : summary}
      </output>
      {write.isError ? (
        <Callout tone="error">{scaleError(write.error)}</Callout>
      ) : null}
      {write.isSuccess && write.data.project.version === project.version ? (
        <output>
          Estimate scale saved. Issues remapped:{" "}
          {write.data.changes.issuesMapped}.
        </output>
      ) : null}
      <div>
        <Button
          size="sm"
          ref={changeButton}
          disabled={!ready || saving}
          onClick={() => {
            setConfirmation(signature);
          }}
        >
          {saving ? "Saving…" : "Change scale"}
        </Button>
      </div>
      <ConfirmDialog
        open={ready && confirmation === signature}
        question={`Use ${names[scale]}?`}
        description={summary}
        cancel="Cancel"
        confirm="Apply scale"
        onCloseAutoFocus={(event) => {
          event.preventDefault();

          if (changeButton.current?.disabled === false)
            changeButton.current.focus();
          else select.current?.focus();
        }}
        busy={saving}
        onCancel={() => {
          setConfirmation(undefined);
        }}
        onConfirm={() => {
          setConfirmation(undefined);
          write.mutate(
            { version: project.version, scale },
            {
              onSuccess: () => {
                setChoice(undefined);
              },
            },
          );
        }}
      />
    </>
  );
}
