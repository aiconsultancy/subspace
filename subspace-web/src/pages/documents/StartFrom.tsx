import { cn } from "cn";

import { FieldError } from "@/components/patterns/FieldError.tsx";
import { ListStatus } from "@/components/patterns/ListStatus.tsx";
import { RadioChoice } from "@/components/patterns/RadioChoice.tsx";

import { projectLabel } from "./use-document-home.ts";

import type { Ref } from "react";
import type { StartFromState } from "./use-start-from.ts";

const errorId = "new-document-template-error";

const blank = { id: null, label: "Blank document", help: "Empty text" };

/** What a new document copies: nothing, or a template. */
export function StartFrom({
  ref,
  start,
  error,
}: {
  readonly ref: Ref<HTMLFieldSetElement>;
  readonly start: StartFromState;
  readonly error: string | undefined;
}) {
  const { home, offers, templateId, templates } = start;

  const choices = offers.map((template) => ({
    id: template.id,
    label: template.title,
    help:
      template.home.kind === "project"
        ? `Template of ${projectLabel(home)}`
        : "Organisation template",
  }));

  return (
    <fieldset
      ref={ref}
      aria-describedby={error === undefined ? undefined : errorId}
      className="flex min-w-0 flex-col gap-1.5"
    >
      <legend className="mb-1.5 text-[13px] leading-snug font-semibold text-strong">
        Start from
      </legend>
      <div className="max-h-[min(60vh,24rem)] divide-y divide-line overflow-y-auto rounded-lg border border-line">
        {[blank, ...choices].map(({ id, label, help }) => (
          <div
            key={id}
            // The whole row chooses, not only its title.
            className={cn(
              "relative px-3 py-2.5 wrap-anywhere [&_label]:after:absolute [&_label]:after:inset-0",
              id === templateId ? "bg-select" : "hover:bg-pane",
            )}
          >
            <RadioChoice
              name="new-document-template"
              value={id ?? "blank"}
              label={label}
              help={help}
              checked={id === templateId}
              onChoose={() => {
                start.handleTemplate(id);
              }}
            />
          </div>
        ))}
      </div>
      <ListStatus
        query={templates}
        loaded={templates.data !== undefined}
        loading="Loading the templates"
        failed="The templates did not load."
      />
      {templates.data?.more === true ? (
        <p className="text-xs text-muted-foreground">
          There are more templates than this list can show.
        </p>
      ) : null}
      <FieldError id={errorId}>{error}</FieldError>
    </fieldset>
  );
}
