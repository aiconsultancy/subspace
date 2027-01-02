import { useId, useLayoutEffect, useRef } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { Button } from "@/components/ui/button.tsx";

import { ModelChoice } from "./ModelChoice.tsx";
import { OwnReview } from "./OwnReview.tsx";
import { describe, offered, readyId } from "./rows.ts";
import { useReviews } from "./use-reviews.ts";

import type { Project } from "@/integrations/projects/types.ts";

/** The reviews that run on a project's code: ready-made ones and its own. */
export function ReviewSettings({
  project,
  editable,
}: {
  readonly project: Project;
  readonly editable: boolean;
}) {
  const form = useReviews(project.key, editable);
  const prefix = useId();
  const focus = useRef<string | null>(null);
  const own = form.rows.filter((row) => row.instructions !== null);

  useLayoutEffect(() => {
    if (focus.current === null) return;
    document.querySelector<HTMLElement>(`[id="${focus.current}"]`)?.focus();
    focus.current = null;
  });

  return (
    <Panel title="Reviews" headingLevel={2}>
      <p className="text-sm text-muted-foreground">
        Each review runs in a fresh session. The reviewer reads the issue and
        the change, and changes nothing.
      </p>
      {form.failed ? (
        <Callout tone="warning">
          The latest reviews could not be read.{" "}
          <Button size="sm" variant="link" onClick={form.handleRefresh}>
            Refresh reviews
          </Button>
        </Callout>
      ) : null}
      {form.loaded ? (
        <>
          <fieldset
            disabled={form.disabled}
            className="flex min-w-0 flex-col gap-3 text-sm"
          >
            <h3 className="font-semibold">Ready-made reviews</h3>
            {offered(form.rows).map(({ name, label, about }) => {
              const id = `${prefix}-${name}`;
              const row = form.rows.find((item) => item.id === readyId(name));

              return (
                <div
                  key={name}
                  className="grid items-start gap-2 border-b border-hair pb-3 sm:grid-cols-[minmax(0,1fr)_12rem]"
                >
                  <div className="flex min-w-0 gap-2">
                    <input
                      id={id}
                      type="checkbox"
                      className="mt-0.5 size-4 shrink-0"
                      aria-describedby={`${id}-about`}
                      checked={row !== undefined}
                      onChange={(event) => {
                        form.handleToggle(name, event.target.checked);
                      }}
                    />
                    <div className="min-w-0">
                      <label htmlFor={id} className="font-medium break-words">
                        {label}
                      </label>
                      <p id={`${id}-about`} className="text-muted-foreground">
                        {about}
                      </p>
                    </div>
                  </div>
                  <ModelChoice
                    id={`${id}-model`}
                    review={label}
                    row={row}
                    onChange={(values) => {
                      form.update(readyId(name), values);
                    }}
                  />
                </div>
              );
            })}
            <h3 className="font-semibold">Your own reviews</h3>
            <p className="text-muted-foreground">
              Write what the reviewer should check, in your own words.
            </p>
            {own.map((row, index) => (
              <OwnReview
                key={row.id}
                id={`${prefix}-${row.id}`}
                number={index + 1}
                row={row}
                onChange={(values) => {
                  form.update(row.id, values);
                }}
                onRemove={
                  editable
                    ? () => {
                        focus.current = `${prefix}-add`;
                        form.handleRemove(row.id);
                      }
                    : undefined
                }
              />
            ))}
            {editable ? (
              <Button
                id={`${prefix}-add`}
                size="sm"
                variant="outline"
                className="self-start"
                disabled={form.rows.length >= 20}
                onClick={() => {
                  focus.current = `${prefix}-${form.handleAdd()}-name`;
                }}
              >
                Add a review
              </Button>
            ) : null}
          </fieldset>
          {form.theirs === null ? null : (
            <Callout tone="warning">
              {form.theirs.length === 0
                ? "Somebody else turned every review off."
                : "Somebody else changed these reviews. They are now:"}
              <ul className="my-2 list-disc pl-5">
                {form.theirs.map((review) => (
                  <li key={review.name}>
                    {describe(review)}
                    {review.instructions === null ? null : (
                      <p className="break-words whitespace-pre-line text-muted-foreground">
                        {review.instructions}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
              <Button size="sm" variant="outline" onClick={form.handleReplace}>
                Replace with mine
              </Button>
            </Callout>
          )}
          {form.error && form.theirs === null ? (
            <Callout tone="error">{form.error}</Callout>
          ) : null}
          {editable ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                disabled={
                  !form.dirty ||
                  form.theirs !== null ||
                  form.pending ||
                  form.problem !== null
                }
                onClick={form.handleSave}
              >
                Save reviews
              </Button>
              {form.dirty ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={form.pending}
                  onClick={form.handleDiscard}
                >
                  Discard review edits
                </Button>
              ) : null}
              <output className="text-sm text-muted-foreground">
                {form.problem ?? (form.saved ? "Reviews saved." : "")}
              </output>
            </div>
          ) : null}
        </>
      ) : null}
    </Panel>
  );
}
