import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";

import type { ReactNode } from "react";

/** The panel a role is in, which may close before the role is saved. */
export interface RolePanel {
  /** Counts the choices that wait, to ask about them before it closes. */
  readonly onWaiting: (count: (waiting: number) => number) => void;
  readonly onSaved: (message: string) => void;
  readonly onRefused: (message: string) => void;
}

export interface RoleSelectProps {
  readonly id: string;
  readonly className?: string;
  readonly "aria-describedby"?: string | undefined;
  /** What it changes, such as "Rui Barros’s role in Payments". */
  readonly subject: string;
  readonly value: string;
  readonly disabled?: boolean;
  /** The options. */
  readonly children: ReactNode;
  /** Saves the choice: null once saved, else why not, for the row to say. */
  readonly onSave: (value: string) => Promise<string | null>;
  readonly panel?: RolePanel;
}

/** Below the fold, the question or the reason would go unnoticed. */
function showInView(element: HTMLElement | null) {
  if (element && "scrollIntoView" in element)
    element.scrollIntoView({ block: "nearest" });
}

/**
 * A role that is sent only once it is confirmed below its list, however it
 * was chosen. A refused choice stays, to confirm again or cancel.
 */
export function RoleSelect({
  id,
  className,
  "aria-describedby": describedBy,
  subject,
  value,
  disabled = false,
  children,
  onSave,
  panel,
}: RoleSelectProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const list = useRef<HTMLSelectElement>(null);
  const waiting = draft !== null && !saving;
  const off = disabled || saving;
  const onWaiting = panel?.onWaiting;

  // It is the saved role by now, so nothing is left to confirm.
  if (draft === value) setDraft(null);

  // Counted before anything else can happen, such as going back.
  useLayoutEffect(() => {
    if (!waiting) return;

    onWaiting?.((count) => count + 1);

    return () => onWaiting?.((count) => count - 1);
  }, [waiting, onWaiting]);

  // Saving turns the row's controls off, which loses focus.
  useEffect(() => {
    if (!saving && document.activeElement?.contains(list.current) === true)
      list.current?.focus();
  }, [saving]);

  function choose(next: string | null) {
    setProblem(null);
    setDraft(next);
  }

  async function save(role: string) {
    setProblem(null);
    setSaving(true);

    const refused = await onSave(role);

    setProblem(refused);
    setSaving(false);

    if (refused === null) setDraft(null);
    else panel?.onRefused(`${subject} was not changed. ${refused}`);
  }

  return (
    <>
      <NativeSelect
        id={id}
        className={className}
        value={draft ?? value}
        disabled={off}
        aria-describedby={describedBy}
        onChange={({ currentTarget }) => {
          const options = Array.from(currentTarget.options);

          list.current = currentTarget;
          setNames(new Map(options.map((item) => [item.value, item.text])));
          choose(currentTarget.value);
        }}
      >
        {children}
      </NativeSelect>
      {draft === null ? null : (
        <div
          ref={showInView}
          className="col-span-full flex flex-wrap items-center gap-2 pt-1"
        >
          <output className="basis-full wrap-anywhere">
            Change {subject} from “{names.get(value)}” to “{names.get(draft)}”?
          </output>
          <Button
            size="sm"
            disabled={off}
            onClick={() => {
              void save(draft);
            }}
          >
            Change
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={() => {
              list.current?.focus();
              choose(null);
            }}
          >
            Cancel
          </Button>
        </div>
      )}
      {problem === null ? null : (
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
