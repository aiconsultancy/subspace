import { useEffect, useRef } from "react";

import { Icon } from "@/components/patterns/Icon.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Button } from "@/components/ui/button.tsx";

import type { useWaitingChange } from "./use-waiting-change.ts";

interface WaitingChangeProps<Value> {
  readonly change: ReturnType<typeof useWaitingChange<Value>>;
  /** The value as it is saved. */
  readonly value: Value;
  readonly nameOf: (value: Value) => string | undefined;
  /** What else the change takes away, as a sentence. */
  readonly loss?: string;
  readonly disabled: boolean;
  /** The latest could not be read, so the saved value may be another. */
  readonly stale: boolean;
}

/** Below the fold, the question or what came of it would go unnoticed. */
function showInView(element: HTMLElement | null) {
  if (element && "scrollIntoView" in element)
    element.scrollIntoView({ block: "nearest" });
}

/** The question a change waits for below its list, then what came of it. */
export function WaitingChange<Value>({
  change,
  value,
  nameOf,
  loss = "",
  disabled,
  stale,
}: WaitingChangeProps<Value>) {
  const { subject, question, draft, saving, problem, done, cancel, save } =
    change;

  const buttons = useRef<HTMLFieldSetElement>(null);

  // Whatever else was chosen may have pushed them down again.
  useEffect(() => {
    if (draft !== null) showInView(buttons.current);
  }, [draft]);

  return (
    <>
      {/* It stays in the page, so the question is announced as it appears. */}
      <output
        id={question}
        className="col-span-full block pt-1 wrap-anywhere empty:hidden"
      >
        {draft === null
          ? null
          : `Change ${subject} from “${nameOf(value)}” to “${nameOf(draft)}”? ${loss}`.trimEnd()}
        {done === null ? null : (
          <span ref={showInView} className="flex gap-1.5 text-xs">
            <Icon name="check" className="shrink-0 text-success" />
            <span className="min-w-0">Saved as “{nameOf(done)}”.</span>
          </span>
        )}
      </output>
      {draft === null ? null : (
        <fieldset
          ref={buttons}
          aria-labelledby={question}
          className="col-span-full flex min-w-0 flex-wrap items-center gap-2 pt-1"
        >
          <Button
            size="sm"
            disabled={disabled || saving}
            onClick={() => {
              void save();
            }}
          >
            Change
          </Button>
          <Button size="sm" variant="ghost" disabled={saving} onClick={cancel}>
            Cancel
          </Button>
          <RefreshNotice failed={stale} />
        </fieldset>
      )}
      {/* Without a change left, there is nothing to try again. */}
      {draft === null || problem === null ? null : (
        <p
          ref={showInView}
          role="alert"
          className="col-span-full pt-1 text-xs text-danger"
        >
          {problem}
        </p>
      )}
    </>
  );
}
