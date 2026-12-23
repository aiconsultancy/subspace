import { Callout } from "@/components/patterns/Callout.tsx";
import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { FormField } from "@/components/patterns/FormField.tsx";
import { Button } from "@/components/ui/button.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";
import { cycleLengths, cyclesAhead, startDays } from "@/lib/cycle-options.ts";
import { humanise } from "@/lib/format/statuses.ts";

import { useCycleSettings } from "./use-cycle-settings.ts";

import type { Project } from "@/integrations/projects/types.ts";

type Schedule = Project["cycleSettings"];

export function CycleEditor({ project }: { readonly project: Project }) {
  const form = useCycleSettings(project);
  const { current, results } = form;

  function select<Field extends keyof Schedule>(
    field: Field,
    label: string,
    choices: readonly Schedule[Field][],
    describe: (value: Schedule[Field]) => string = String,
  ) {
    const id = `cycle-${field}`;
    const error = form.errors[field];

    return (
      <FormField id={id} label={label} error={error}>
        <NativeSelect
          id={id}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          disabled={field !== "enabled" && !current.enabled}
          value={String(current[field])}
          onChange={(event) => {
            const value = choices.find(
              (choice) => String(choice) === event.target.value,
            );

            if (value !== undefined) form.edit(field, value);
          }}
        >
          {choices.map((choice) => (
            <option key={String(choice)} value={String(choice)}>
              {describe(choice)}
            </option>
          ))}
        </NativeSelect>
      </FormField>
    );
  }

  return (
    <>
      <fieldset
        disabled={form.pending || form.stale}
        className="grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1fr_1fr_1.6fr]"
      >
        {select("enabled", "Schedule cycles", [false, true], (on) =>
          on ? "On" : "Off",
        )}
        {select("startDay", "Start day", startDays, humanise)}
        {select("lengthWeeks", "Length (weeks)", cycleLengths)}
        {select("cyclesAhead", "Cycles ahead", cyclesAhead)}
        {select("carryOver", "Unfinished issues", [true, false], (carry) =>
          carry ? "Carry over to next cycle" : "Remove from cycle",
        )}
      </fieldset>
      {current.enabled ? (
        <p className="text-sm text-muted-foreground">
          Dates follow UTC. A new start day or length changes upcoming cycles
          only.{" "}
          {current.carryOver
            ? "Unfinished issues move to the next cycle when this one ends."
            : "Unfinished issues stay open without a cycle when this one ends."}
        </p>
      ) : null}
      {form.warning ? <Callout tone="warning">{form.warning}</Callout> : null}
      {form.error ? <Callout tone="error">{form.error}</Callout> : null}
      {form.stale ? (
        <Callout tone="warning">
          The project changed.{" "}
          {form.waiting
            ? "Reload the latest schedule before saving."
            : "Compare your choices with the saved schedule above."}{" "}
          <Button
            size="sm"
            variant="outline"
            onClick={form.waiting ? form.handleReload : form.handleKeep}
          >
            {form.waiting ? "Reload schedule" : "Keep my cycle edits"}
          </Button>
        </Callout>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={!form.ready} onClick={form.handleSubmit}>
          {form.pending ? "Saving…" : "Save cycle settings"}
        </Button>
        {form.dirty ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={form.pending}
            onClick={form.handleDiscard}
          >
            Discard cycle edits
          </Button>
        ) : null}
      </div>
      {results ? (
        <output>
          Cycle settings saved. Cycles created {results.cyclesCreated} · Removed{" "}
          {results.cyclesRemoved} · Rescheduled {results.cyclesRedated} · Issues
          released {results.issuesReleased}
        </output>
      ) : null}
      <ConfirmDialog
        open={form.confirming}
        question={
          current.enabled ? "Remove upcoming cycles?" : "Turn off cycles?"
        }
        description={form.warning}
        cancel="Cancel"
        confirm={current.enabled ? "Remove cycles" : "Turn off cycles"}
        onCancel={form.handleCancel}
        onConfirm={form.handleSave}
      />
    </>
  );
}
