import { useId } from "react";

import { FormField } from "@/components/patterns/FormField.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { Input, NativeSelect, Textarea } from "@/components/ui/input.tsx";
import { humanise } from "@/lib/format/statuses.ts";
import { initiativeStatuses } from "@/lib/initiative-hierarchy.ts";

import { DraftActions } from "./DraftActions.tsx";
import { InitiativeParentField } from "./InitiativeParentField.tsx";
import { useInitiativeDetailsDraft } from "./use-initiative-draft.ts";

import type { InitiativeDetail } from "@/integrations/initiatives/types.ts";

const fields = [
  "name",
  "description",
  "status",
  "targetDate",
  "parentId",
] as const;

type Edits = Partial<Pick<InitiativeDetail, (typeof fields)[number]>>;

function changesTo(initiative: InitiativeDetail, values: Edits) {
  const normalised = { ...values, name: values.name?.trim() };

  return Object.fromEntries(
    fields.flatMap((field) => {
      const value = normalised[field];

      return value === undefined || value === initiative[field]
        ? []
        : [[field, value]];
    }),
  );
}

export function DetailsEditor({
  initiative,
}: {
  readonly initiative: InitiativeDetail;
}) {
  const id = useId();

  const { draft, current, parentChoices } =
    useInitiativeDetailsDraft(initiative);

  const invalidParent =
    current.parentId !== initiative.parentId && parentChoices.unavailable;

  const changes = changesTo(initiative, draft.values ?? {});
  const noChanges = Object.keys(changes).length === 0;

  function latest(field: (typeof fields)[number]) {
    if (field === "parentId")
      return initiative.parentId === null
        ? "Top level"
        : (parentChoices.existingParent?.name ??
            initiative.path.at(-1)?.name ??
            "Unavailable parent");

    if (field === "status") return humanise(initiative.status);

    return initiative[field] ?? "Empty";
  }

  return (
    <Panel title="Initiative details" headingLevel={2}>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();

          if (!invalidParent && !noChanges && current.name.trim())
            draft.save((version) => ({
              kind: "details",
              body: { ...changes, version },
            }));
        }}
      >
        <fieldset
          className="grid min-w-0 gap-3 sm:grid-cols-2"
          disabled={draft.pending}
        >
          <FormField id={`${id}-name`} label="Initiative name">
            <Input
              id={`${id}-name`}
              required
              maxLength={120}
              value={current.name}
              onChange={(event) => {
                draft.edit({ name: event.target.value });
              }}
            />
          </FormField>
          <InitiativeParentField
            id={`${id}-parent`}
            value={current.parentId}
            choices={parentChoices}
            onChange={(parentId) => {
              draft.edit({ parentId });
            }}
          />
          <FormField
            id={`${id}-description`}
            label="Description"
            className="sm:col-span-2"
          >
            <Textarea
              id={`${id}-description`}
              rows={3}
              maxLength={65_536}
              value={current.description ?? ""}
              onChange={(event) => {
                draft.edit({ description: event.target.value || null });
              }}
            />
          </FormField>
          <FormField id={`${id}-status`} label="Status">
            <NativeSelect
              id={`${id}-status`}
              value={current.status}
              onChange={(event) => {
                const status = initiativeStatuses.find(
                  (value) => value === event.target.value,
                );

                if (status) draft.edit({ status });
              }}
            >
              {initiativeStatuses.map((status) => (
                <option key={status} value={status}>
                  {humanise(status)}
                </option>
              ))}
            </NativeSelect>
          </FormField>
          <FormField id={`${id}-target`} label="Target date">
            <Input
              id={`${id}-target`}
              type="date"
              value={current.targetDate ?? ""}
              onChange={(event) => {
                draft.edit({ targetDate: event.target.value || null });
              }}
            />
          </FormField>
        </fieldset>
        <DraftActions
          draft={draft}
          label="Save details"
          blocked={invalidParent || noChanges || !current.name.trim()}
          latest={
            <ul>
              {fields.flatMap((field) =>
                draft.values?.[field] === undefined
                  ? []
                  : [
                      <li className="break-words" key={field}>
                        {field === "parentId"
                          ? "Parent initiative"
                          : humanise(field)}{" "}
                        · {latest(field)}
                      </li>,
                    ],
              )}
            </ul>
          }
        />
      </form>
    </Panel>
  );
}
