import { cn } from "cn";

import { FieldError } from "@/components/patterns/FieldError.tsx";
import { ListStatus } from "@/components/patterns/ListStatus.tsx";
import { RadioChoice } from "@/components/patterns/RadioChoice.tsx";

import { projectLabel } from "./use-document-home.ts";

import type { StartFromState } from "./use-start-from.ts";

const errorId = "new-document-template-error";

const blank = {
  value: "blank",
  label: "Blank document",
  help: "Empty text",
  template: null,
};

/** The templates to choose from: the home's first, then the organisation's. */
function offered({ home, templates: { data } }: StartFromState) {
  const { project = [], organisation = [] } = data ?? {};

  return [...project, ...organisation].flatMap((template) =>
    template.archivedAt === null
      ? {
          value: template.id,
          label: template.title,
          help:
            template.home.kind === "project"
              ? `Template of ${projectLabel(home)}`
              : "Organisation template",
          template,
        }
      : [],
  );
}

/** What a new document copies: nothing, or a template. */
export function StartFrom({
  start,
  error,
}: {
  readonly start: StartFromState;
  readonly error: string | undefined;
}) {
  const { template: chosen, templates } = start;

  return (
    <fieldset
      aria-describedby={error === undefined ? undefined : errorId}
      className="flex min-w-0 flex-col gap-1.5"
    >
      <legend className="mb-1.5 text-[13px] leading-snug font-semibold text-strong">
        Start from
      </legend>
      <div className="max-h-[min(60vh,24rem)] divide-y divide-line overflow-y-auto rounded-lg border border-line">
        {[blank, ...offered(start)].map(({ value, label, help, template }) => (
          <div
            key={value}
            // The whole row chooses, not only its title.
            className={cn(
              "relative px-3 py-2.5 wrap-anywhere [&_label]:after:absolute [&_label]:after:inset-0",
              chosen?.id === template?.id ? "bg-select" : "hover:bg-pane",
            )}
          >
            <RadioChoice
              name="new-document-template"
              value={value}
              label={label}
              help={help}
              checked={chosen?.id === template?.id}
              onChoose={() => {
                start.handleTemplate(template);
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
