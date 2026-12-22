import { Button } from "@/components/ui/button.tsx";
import { Callout } from "@/components/patterns/Callout.tsx";
import { FormField } from "@/components/patterns/FormField.tsx";
import { Input, NativeSelect, Textarea } from "@/components/ui/input.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import {
  describeStatus,
  humanise,
  priorityLabel,
  priorityLabels,
} from "@/lib/format/statuses.ts";
import { useAssignable } from "@/integrations/people/queries.ts";

import { useProjectDetails } from "./use-project-details.ts";

import type { Project, ProjectStatus } from "@/integrations/projects/types.ts";

const statuses: readonly ProjectStatus[] = [
  "backlog",
  "planned",
  "started",
  "paused",
  "completed",
  "canceled",
];

export function DetailSettings({
  project,
  editable,
}: {
  readonly project: Project;
  readonly editable: boolean;
}) {
  const people = useAssignable(project.key, editable);

  const {
    write,
    draft,
    setDraft,
    current,
    error,
    errors,
    stale,
    edit,
    save,
    fields,
  } = useProjectDetails(project, editable);

  function latest(field: keyof typeof fields) {
    if (field === "leadId") return project.leadName ?? "Unavailable lead";

    if (field === "priority") return priorityLabel(project.priority);

    if (field === "status")
      return describeStatus("project", project.status).label;

    return project[field] ?? "Empty";
  }

  function dateField(field: "startDate" | "targetDate", label: string) {
    return (
      <FormField id={field} label={label} error={errors[field]}>
        <Input
          id={field}
          aria-invalid={errors[field] ? true : undefined}
          aria-describedby={errors[field] ? `${field}-error` : undefined}
          type="date"
          value={current[field] ?? ""}
          onChange={(event) => {
            edit({ [field]: event.target.value || null });
          }}
        />
      </FormField>
    );
  }

  return (
    <Panel title="Project details" headingLevel={2}>
      <RefreshNotice failed={people.isError} />
      <fieldset
        className="grid min-w-0 gap-3 sm:grid-cols-2"
        disabled={!editable || write.isPending}
      >
        <FormField id="name" label="Project name" error={errors.name}>
          <Input
            id="name"
            aria-invalid={errors.name ? true : undefined}
            aria-describedby={errors.name ? "name-error" : undefined}
            maxLength={120}
            value={current.name}
            onChange={(event) => {
              edit({ name: event.target.value });
            }}
          />
        </FormField>
        <FormField id="leadId" label="Project lead" error={errors.leadId}>
          <NativeSelect
            id="leadId"
            aria-invalid={errors.leadId ? true : undefined}
            aria-describedby={errors.leadId ? "leadId-error" : undefined}
            value={current.leadId}
            onChange={(event) => {
              edit({ leadId: event.target.value });
            }}
          >
            <option value={project.leadId}>
              {project.leadName ?? "Unavailable lead"}
            </option>
            {people.data
              ?.filter(
                (person) =>
                  person.kind === "human" && person.id !== project.leadId,
              )
              .map((person) => (
                <option key={person.id} value={person.id}>
                  {person.displayName}
                </option>
              ))}
          </NativeSelect>
        </FormField>
        <FormField
          id="description"
          label="Description"
          className="sm:col-span-2"
          error={errors.description}
        >
          <Textarea
            id="description"
            aria-invalid={errors.description ? true : undefined}
            aria-describedby={
              errors.description ? "description-error" : undefined
            }
            rows={3}
            maxLength={50_000}
            value={current.description ?? ""}
            onChange={(event) => {
              edit({ description: event.target.value || null });
            }}
          />
        </FormField>
        <FormField id="status" label="Status" error={errors.status}>
          <NativeSelect
            id="status"
            aria-invalid={errors.status ? true : undefined}
            aria-describedby={errors.status ? "status-error" : undefined}
            value={current.status}
            onChange={(event) => {
              const status = statuses.find(
                (value) => value === event.target.value,
              );

              if (status) edit({ status });
            }}
          >
            {statuses.map((value) => (
              <option key={value} value={value}>
                {describeStatus("project", value).label}
              </option>
            ))}
          </NativeSelect>
        </FormField>
        <FormField id="priority" label="Priority" error={errors.priority}>
          <NativeSelect
            id="priority"
            aria-invalid={errors.priority ? true : undefined}
            aria-describedby={errors.priority ? "priority-error" : undefined}
            value={current.priority}
            onChange={(event) => {
              edit({ priority: Number(event.target.value) });
            }}
          >
            {priorityLabels.map((label, value) => (
              <option key={label} value={value}>
                {label}
              </option>
            ))}
          </NativeSelect>
        </FormField>
        {dateField("startDate", "Start date")}
        {dateField("targetDate", "Target date")}
      </fieldset>
      {error ? <Callout tone="error">{error}</Callout> : null}
      {draft && stale && !write.isPending ? (
        <Callout tone="warning">
          This project changed. Review the current values before keeping your
          edits.
          <ul>
            {Object.values(fields)
              .filter((field) => draft.changes[field] !== undefined)
              .map((field) => (
                <li key={field} className="break-words">
                  {field === "leadId" ? "Project lead" : humanise(field)} ·{" "}
                  {latest(field)}
                </li>
              ))}
          </ul>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              write.reset();
              setDraft({ ...draft, version: project.version });
            }}
          >
            Keep my edits
          </Button>
        </Callout>
      ) : null}
      {editable ? (
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            disabled={
              !draft || write.isPending || !current.name.trim() || stale
            }
            onClick={save}
          >
            Save details
          </Button>
          {draft ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={write.isPending}
              onClick={() => {
                setDraft(null);
                write.reset();
              }}
            >
              Discard edits
            </Button>
          ) : null}
          {write.isSuccess ? <output>Project details saved.</output> : null}
        </div>
      ) : null}
    </Panel>
  );
}
