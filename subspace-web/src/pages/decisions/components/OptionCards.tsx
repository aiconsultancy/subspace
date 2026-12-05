import { cn } from "cn";

import { optionErrorId, optionHintId } from "@/pages/decisions/answer-ids.ts";
import { RefText } from "@/components/content";
import { StatusLozenge } from "@/components/patterns/StatusLozenge.tsx";

import type { DecisionOption } from "@/integrations/decisions/types.ts";

export interface OptionCardsProps {
  readonly options: readonly DecisionOption[];
  readonly recommendedId: string | null;
  readonly chosen: string | null;
  readonly error: string | null;
  readonly disabled: boolean;
  readonly onChoose: (optionId: string) => void;
}

/** The answer's options as cards; the whole card picks its option. */
export function OptionCards({
  options,
  recommendedId,
  chosen,
  error,
  disabled,
  onChoose,
}: OptionCardsProps) {
  return (
    <fieldset
      className="flex min-w-0 flex-col gap-2"
      aria-invalid={error === null ? undefined : true}
      aria-describedby={error === null ? undefined : optionErrorId}
    >
      <legend className="sr-only">Your answer</legend>
      {options.map((option) => {
        const checked = option.id === chosen;
        const hint = option.description?.trim() ?? "";

        return (
          <label
            key={option.id}
            className={cn(
              "flex cursor-pointer items-start gap-3 rounded-lg border bg-background px-3.5 py-3",
              checked
                ? "border-primary ring-1 ring-primary ring-inset"
                : "border-line hover:border-muted-foreground/50",
            )}
          >
            <input
              type="radio"
              name="decision-answer-option"
              value={option.id}
              checked={checked}
              disabled={disabled}
              aria-describedby={
                hint === "" ? undefined : optionHintId(option.id)
              }
              className="mt-0.5 size-4 shrink-0 accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
              onChange={() => {
                onChoose(option.id);
              }}
            />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="flex flex-wrap items-center gap-2 font-semibold text-strong">
                <RefText text={option.label} />
                {option.id === recommendedId ? (
                  <StatusLozenge
                    kind="decision"
                    value="recommended"
                    label="Recommended"
                    tone="success"
                  />
                ) : null}
              </span>
              {hint === "" ? null : (
                <span
                  id={optionHintId(option.id)}
                  className="text-[13px] text-muted-foreground"
                >
                  <RefText text={hint} />
                </span>
              )}
            </span>
          </label>
        );
      })}
      {error === null ? null : (
        <p id={optionErrorId} role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      )}
    </fieldset>
  );
}
