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
import { mayHaveSaved } from "@/lib/api/errors.ts";

import type { ApiError } from "@/lib/api/errors.ts";

/** A failed change in full, for where its row does not say what it was. */
export function describeRefusal(
  subject: string,
  error: ApiError,
  reason: string,
) {
  return mayHaveSaved(error)
    ? `The change to ${subject} could not be confirmed. ${reason}`
    : `${subject} was not changed. ${reason}`;
}

/** The panel a change is in, which may close before it is saved. */
export interface WaitingPanel {
  /** Counts the changes that wait, where closing asks about them first. */
  readonly onWaiting?: (count: (waiting: number) => number) => void;
  /**
   * False once the person closed, left or dropped the row, and so read what it
   * said. An answer after that is told on the page.
   */
  readonly isOpen: () => boolean;
}

export interface WaitingChangeOptions<Value> {
  /** What it changes, such as "Rui Barros’s role in Payments". */
  readonly subject: string;
  /** Saves the change: null once saved, else the error. */
  readonly onSave: (draft: Value) => Promise<ApiError | null>;
  /** The error in words, for the row to say. */
  readonly explain: (error: ApiError) => string;
  readonly panel?: WaitingPanel;
}

/**
 * A change that is sent only once it is confirmed in its row, however it was
 * made. A refused one stays, to confirm again or cancel. `isOver` says that a
 * change has nothing left to confirm. `list` is what focus goes back to.
 */
export function useWaitingChange<Value>(
  { subject, onSave, explain, panel }: WaitingChangeOptions<Value>,
  isOver: (draft: Value) => boolean,
) {
  const { sessionResets } = useServices();
  const session = useMemo(() => sessionResets.scope(), [sessionResets]);
  const [draft, setDraft] = useState<Value | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<Value | null>(null);
  const list = useRef<HTMLSelectElement>(null);
  const moveFocus = useRef(false);
  const refusal = useRef<string | null>(null);
  const question = useId();
  const waiting = draft !== null && !saving;
  const { onWaiting, isOpen } = panel ?? {};

  if (draft !== null && isOver(draft)) setDraft(null);

  // Counted before anything else can happen, such as going back.
  useLayoutEffect(() => {
    if (!waiting) return;

    onWaiting?.((count) => count + 1);

    return () => onWaiting?.((count) => count - 1);
  }, [waiting, onWaiting]);

  useEffect(() => {
    // The row may be off a moment longer, until it hears of the answer.
    if (saving || !moveFocus.current || list.current?.disabled === true) return;

    moveFocus.current = false;

    // Saving turned the row's controls off, unless the person has moved on.
    if (document.activeElement?.contains(list.current) === true)
      list.current?.focus();
  });

  const tellRefusal = useEffectEvent(() => {
    // Without a change left, there is nothing to try again.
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

  function choose(next: Value | null) {
    refusal.current = null;
    setProblem(null);
    setDone(null);
    setDraft(next);
  }

  function cancel() {
    list.current?.focus();
    choose(null);
  }

  async function save() {
    if (draft === null) return;

    moveFocus.current = true;
    refusal.current = null;
    setProblem(null);
    setSaving(true);

    const error = await onSave(draft);

    setSaving(false);

    if (error === null) {
      setDraft(null);

      // Without a panel over it, the page says so.
      if (onWaiting !== undefined) setDone(draft);

      return;
    }

    const reason = explain(error);

    const message = describeRefusal(subject, error, reason);

    setProblem(reason);
    refusal.current = message;

    // Its row is gone, or going: say it on the page, to the same person.
    if (session.current && (list.current === null || isOpen?.() === false))
      toast.error(message);
  }

  return {
    subject,
    list,
    question,
    draft,
    saving,
    problem,
    // Someone else may have changed it again since.
    done: done !== null && isOver(done) ? done : null,
    choose,
    cancel,
    save,
  };
}
