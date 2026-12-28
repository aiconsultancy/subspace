import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";

import { useServices } from "@/app/services-context.ts";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Button } from "@/components/ui/button.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";
import { mayHaveSaved } from "@/lib/api/errors.ts";

import type { ApiError } from "@/lib/api/errors.ts";

/** The panel a role is in, which may close before the role is saved. */
export interface RolePanel {
  /** Counts the choices that wait, to ask about them before it closes. */
  readonly onWaiting: (count: (waiting: number) => number) => void;
  readonly onSaved: (message: string) => void;
  /**
   * False once the person closed, left or dropped the row, and so read what it
   * said. An answer after that is told on the page.
   */
  readonly isOpen: () => boolean;
}

export interface RoleOption<Role extends string> {
  readonly value: Role;
  readonly label: string;
  /** Not to be chosen: it only names a role that was set or chosen before. */
  readonly withheld?: boolean;
}

export interface RoleSelectProps<Role extends string> {
  readonly id: string;
  readonly className?: string;
  readonly "aria-describedby"?: string | undefined;
  /** What it changes, such as "Rui Barros’s role in Payments". */
  readonly subject: string;
  readonly value: Role;
  readonly options: readonly RoleOption<Role>[];
  readonly disabled?: boolean;
  /** The latest could not be read, so the saved role may be another. */
  readonly stale: boolean;
  /** Saves the choice: null once saved, else the error. */
  readonly onSave: (value: Role) => Promise<ApiError | null>;
  /** The error in words, for the row to say. */
  readonly explain: (error: ApiError) => string;
  readonly panel?: Partial<RolePanel> & Pick<RolePanel, "isOpen">;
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
export function RoleSelect<Role extends string>({
  id,
  className,
  "aria-describedby": describedBy,
  subject,
  value,
  options,
  disabled = false,
  stale,
  onSave,
  explain,
  panel,
}: RoleSelectProps<Role>) {
  const { sessionResets } = useServices();
  const session = useMemo(() => sessionResets.scope(), [sessionResets]);
  const [draft, setDraft] = useState<Role | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const list = useRef<HTMLSelectElement>(null);
  const moveFocus = useRef(false);
  const refusal = useRef<string | null>(null);
  const question = useId();
  const waiting = draft !== null && !saving;
  const off = disabled || saving;
  const { onWaiting, isOpen } = panel ?? {};

  const listed = options.filter(
    (item) => !item.withheld || item.value === value || item.value === draft,
  );

  // Looked up as it shows: a role from above can change while this one waits.
  const nameOf = (role: Role) =>
    options.find((item) => item.value === role)?.label;

  // It is the saved role by now, so nothing is left to confirm.
  if (draft === value) setDraft(null);

  // Counted before anything else can happen, such as going back.
  useLayoutEffect(() => {
    if (!waiting) return;

    onWaiting?.((count) => count + 1);

    return () => onWaiting?.((count) => count - 1);
  }, [waiting, onWaiting]);

  useEffect(() => {
    if (saving || !moveFocus.current) return;

    moveFocus.current = false;

    // Saving turned the row's controls off, unless the person has moved on.
    if (document.activeElement?.contains(list.current) === true)
      list.current?.focus();
  }, [saving]);

  const tellRefusal = useEffectEvent(() => {
    // Without a choice left, there is nothing to try again.
    if (draft === null || refusal.current === null) return;

    if (session.current && isOpen?.() !== false) toast.error(refusal.current);
  });

  // The reason goes with its row, as when someone else removed the person.
  useEffect(
    () => () => {
      tellRefusal();
    },
    [],
  );

  function choose(next: Role | null) {
    refusal.current = null;
    setProblem(null);
    setDraft(next);
  }

  async function save(role: Role) {
    moveFocus.current = true;
    refusal.current = null;
    setProblem(null);
    setSaving(true);

    const error = await onSave(role);

    setSaving(false);

    if (error === null) {
      setDraft(null);

      return;
    }

    const reason = explain(error);

    const message = mayHaveSaved(error)
      ? `The change to ${subject} could not be confirmed. ${reason}`
      : `${subject} was not changed. ${reason}`;

    setProblem(reason);
    refusal.current = message;

    // Its row is gone, or going: say it on the page, to the same person.
    if (session.current && (list.current === null || isOpen?.() === false))
      toast.error(message);
  }

  return (
    <>
      <NativeSelect
        ref={list}
        id={id}
        className={className}
        value={draft ?? value}
        disabled={off || listed.length < 2}
        aria-describedby={describedBy}
        onChange={({ currentTarget }) => {
          const chosen = options.find(
            (item) => item.value === currentTarget.value,
          );

          choose(chosen?.value ?? null);
        }}
      >
        {listed.map((item) => (
          <option key={item.value} value={item.value}>
            {item.label}
          </option>
        ))}
      </NativeSelect>
      {/* It stays in the page, so the question is announced as it appears. */}
      <output
        id={question}
        className="col-span-full block pt-1 wrap-anywhere empty:hidden"
      >
        {draft === null
          ? ""
          : `Change ${subject} from “${nameOf(value)}” to “${nameOf(draft)}”?`}
      </output>
      {draft === null ? null : (
        <fieldset
          ref={showInView}
          aria-labelledby={question}
          className="col-span-full flex min-w-0 flex-wrap items-center gap-2 pt-1"
        >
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
          <RefreshNotice failed={stale} />
        </fieldset>
      )}
      {/* Without a choice left, there is nothing to try again. */}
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
