import { Input, NativeSelect, Textarea } from "@/components/ui/input.tsx";
import { describedBy, invalidWith } from "@/components/patterns/field-aria.ts";
import { titleLimit } from "@/pages/decisions/log-decision.ts";

import { EvidenceFields } from "./EvidenceFields.tsx";
import { Callout } from "@/components/patterns/Callout.tsx";
import { FormField } from "@/components/patterns/FormField.tsx";
import { LinkedIssuesField } from "./LinkedIssuesField.tsx";

import type { UserChoice } from "@/integrations/people/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { LogFieldsProps } from "@/pages/decisions/log-decision.ts";

export interface LogDecisionFieldsProps extends LogFieldsProps {
  readonly projects: readonly Project[];
  readonly me: { readonly id: string; readonly name: string };
  readonly makers: readonly UserChoice[];
  /** What the API said about the whole form, above the fields. */
  readonly formError: string | null;
}

type ExtraText = "why" | "context" | "alternatives" | "implications";

const statusChoices = [
  ["accepted", "Decided"],
  ["proposed", "Proposed, still to decide"],
] as const;

function errorId(id: string, error: string | undefined) {
  return describedBy(error !== undefined && `${id}-error`);
}

/** The Log a decision form's fields, in order. */
export function LogDecisionFields(props: LogDecisionFieldsProps) {
  const { values, edit, errors, projects, me, makers, disabled, formError } =
    props;

  const others = makers.filter((person) => person.id !== me.id);

  const optionalText = (id: string, key: ExtraText, label: string) => (
    <FormField id={id} label={label}>
      <Textarea
        id={id}
        rows={3}
        value={values[key]}
        readOnly={disabled}
        onChange={(event) => {
          edit.text(key, event.target.value);
        }}
      />
    </FormField>
  );

  return (
    <div className="flex flex-col gap-4">
      {formError === null ? null : <Callout tone="error">{formError}</Callout>}
      {projects.length > 1 ? (
        <FormField id="log-project" label="Project" error={errors.project}>
          <NativeSelect
            id="log-project"
            value={values.projectId}
            disabled={disabled}
            aria-invalid={invalidWith(errors.project)}
            aria-describedby={errorId("log-project", errors.project)}
            onChange={(event) => {
              edit.text("projectId", event.target.value, "project");
            }}
          >
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </NativeSelect>
        </FormField>
      ) : null}
      <FormField id="log-title" label="Title" error={errors.title}>
        <Input
          id="log-title"
          placeholder="What was decided, in one line"
          maxLength={titleLimit}
          value={values.title}
          readOnly={disabled}
          aria-required="true"
          aria-invalid={invalidWith(errors.title)}
          aria-describedby={errorId("log-title", errors.title)}
          onChange={(event) => {
            edit.text("title", event.target.value, "title");
          }}
        />
      </FormField>
      <div className="grid grid-cols-1 gap-3.5 min-[521px]:grid-cols-2">
        <fieldset className="flex min-w-0 flex-col gap-1.5">
          <legend className="mb-1.5 text-[13px] font-semibold text-strong">
            Status
          </legend>
          {statusChoices.map(([value, label]) => (
            <label key={value} className="flex items-center gap-2 text-[13px]">
              <input
                type="radio"
                name="log-status"
                value={value}
                checked={values.status === value}
                disabled={disabled}
                className="size-4 accent-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring"
                onChange={() => {
                  edit.status(value);
                }}
              />
              {label}
            </label>
          ))}
        </fieldset>
        <FormField
          id="log-date"
          label={values.status === "proposed" ? "Proposed on" : "Decided on"}
          error={errors.decidedOn}
        >
          <Input
            id="log-date"
            type="date"
            value={values.decidedOn}
            readOnly={disabled}
            aria-invalid={invalidWith(errors.decidedOn)}
            aria-describedby={errorId("log-date", errors.decidedOn)}
            onChange={(event) => {
              edit.text("decidedOn", event.target.value, "decidedOn");
            }}
          />
        </FormField>
      </div>
      <FormField id="log-maker" label="Made by" error={errors.maker}>
        <NativeSelect
          id="log-maker"
          value={values.makerId}
          disabled={disabled}
          aria-invalid={invalidWith(errors.maker)}
          aria-describedby={errorId("log-maker", errors.maker)}
          onChange={(event) => {
            edit.text("makerId", event.target.value);
          }}
        >
          <option value={me.id}>{`${me.name} (you)`}</option>
          {others.map((person) => (
            <option key={person.id} value={person.id}>
              {person.displayName}
            </option>
          ))}
        </NativeSelect>
      </FormField>
      <FormField
        id="log-decision"
        label="Decision"
        error={errors.decision}
        help="Markdown works, as in Subspace Desktop."
      >
        <Textarea
          id="log-decision"
          rows={5}
          value={values.decision}
          readOnly={disabled}
          aria-required="true"
          aria-invalid={invalidWith(errors.decision)}
          aria-describedby={describedBy(
            "log-decision-help",
            errors.decision !== undefined && "log-decision-error",
          )}
          onChange={(event) => {
            edit.text("decision", event.target.value, "decision");
          }}
        />
      </FormField>
      {optionalText("log-why", "why", "Why")}
      <details>
        <summary className="cursor-pointer rounded-sm text-[13px] font-semibold text-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring">
          Context, alternatives and implications
        </summary>
        <div className="mt-3.5 flex flex-col gap-3.5">
          {optionalText("log-context", "context", "Context")}
          {optionalText(
            "log-alternatives",
            "alternatives",
            "Alternatives considered",
          )}
          {optionalText("log-implications", "implications", "Implications")}
        </div>
      </details>
      <LinkedIssuesField
        issues={values.issues}
        error={errors.issues}
        disabled={disabled}
        onChange={(issues) => {
          edit.issues(issues);
        }}
      />
      <FormField
        id="log-supersedes"
        label="Replaces an earlier decision (optional)"
        error={errors.supersedes}
      >
        <Input
          id="log-supersedes"
          placeholder="For example D-00042-PLAT"
          autoComplete="off"
          value={values.supersedes}
          readOnly={disabled}
          aria-invalid={invalidWith(errors.supersedes)}
          aria-describedby={errorId("log-supersedes", errors.supersedes)}
          onChange={(event) => {
            edit.text("supersedes", event.target.value, "supersedes");
          }}
        />
      </FormField>
      <EvidenceFields
        values={values}
        edit={edit}
        errors={errors}
        disabled={disabled}
      />
    </div>
  );
}
