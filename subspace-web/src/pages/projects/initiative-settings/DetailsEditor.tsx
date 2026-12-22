import { useId } from "react";

import { FormField } from "@/components/patterns/FormField.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { Input, NativeSelect, Textarea } from "@/components/ui/input.tsx";
import { useInitiatives } from "@/integrations/initiatives/queries.ts";
import { humanise } from "@/lib/format/statuses.ts";
import { possibleParents } from "@/lib/initiative-hierarchy.ts";

import { DraftActions } from "./DraftActions.tsx";
import { useInitiativeDraft } from "./use-initiative-draft.ts";

import type { InitiativeDetail } from "@/integrations/initiatives/types.ts";

const statuses = ["planned", "active", "completed", "canceled"] as const;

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
  const directory = useInitiatives(true, true);

  const draft = useInitiativeDraft<Edits>(initiative, (version, values) => ({
    kind: "details",
    body: { ...changesTo(initiative, values), version },
  }));

  const current = { ...initiative, ...draft.values };
  const parents = possibleParents(initiative, directory.data ?? []);

  const existingParent = directory.data?.find(
    ({ id: candidate }) => candidate === initiative.parentId,
  );

  const parentChanged = current.parentId !== initiative.parentId;

  const invalidParent =
    parentChanged &&
    current.parentId !== null &&
    !parents.some(({ id: candidate }) => candidate === current.parentId);

  const noChanges =
    Object.keys(changesTo(initiative, draft.values ?? {})).length === 0;

  function latest(field: (typeof fields)[number]) {
    if (field === "parentId")
      return initiative.parentId === null
        ? "Top level"
        : (existingParent?.name ??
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

          if (!invalidParent && !noChanges && current.name.trim()) draft.save();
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
          <FormField id={`${id}-parent`} label="Parent initiative">
            <NativeSelect
              id={`${id}-parent`}
              value={current.parentId ?? ""}
              disabled={directory.data === undefined || directory.isError}
              onChange={(event) => {
                draft.edit({ parentId: event.target.value || null });
              }}
            >
              <option value="">Top level</option>
              {current.parentId &&
              !parents.some(
                ({ id: candidate }) => candidate === current.parentId,
              ) ? (
                <option value={current.parentId} disabled>
                  {existingParent?.name ?? "Unavailable parent"}
                </option>
              ) : null}
              {parents.map((item) => (
                <option key={item.id} value={item.id}>
                  {[...item.path.map(({ name }) => name), item.name].join(
                    " / ",
                  )}
                </option>
              ))}
            </NativeSelect>
          </FormField>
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
                const status = statuses.find(
                  (value) => value === event.target.value,
                );

                if (status) draft.edit({ status });
              }}
            >
              {statuses.map((status) => (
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
