import { useRef, useState } from "react";
import { toast } from "sonner";

import { useServices } from "@/app/services-context.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import { evidenceNeighbours } from "./use-evidence-item-focus.ts";

/** Long enough to read the reason once more after its question has closed. */
const reasonTime = 10_000;

interface RemovalFocus {
  readonly opener: HTMLButtonElement;
  readonly neighbours: readonly string[];
}

interface RemovalProblem {
  readonly message: string;
  readonly toastId: number | string;
}

interface RemovalOptions<T> {
  readonly successMessage: string;
  readonly canRemove: (selection: T) => boolean;
  readonly focusFallback: (neighbours: readonly string[]) => void;
}

/** Owns the selection until the dialog closes and tracks any pending removal. */
export function useIssueEvidenceRemoval<T extends { readonly id: string }>({
  successMessage,
  canRemove,
  focusFallback,
}: RemovalOptions<T>) {
  const { sessionResets } = useServices();
  const [selection, setSelection] = useState<T | null>(null);
  const [problem, setProblem] = useState<RemovalProblem | null>(null);
  const [busy, setBusy] = useState(false);
  const focus = useRef<RemovalFocus>(null);
  const pending = useRef<{ dismissed: boolean }>(null);
  /** The toast of the last failure for each target, which outlives its question. */
  const reasons = useRef(new Map<string, RemovalProblem["toastId"]>());

  // Retire the selection before children render if a read or access change closes it.
  if (selection !== null && !canRemove(selection)) setSelection(null);

  function open(target: T, opener: HTMLButtonElement, ids: readonly string[]) {
    focus.current = { opener, neighbours: evidenceNeighbours(ids, target.id) };
    setProblem(null);
    setSelection(target);
  }

  async function remove(write: (target: T) => Promise<unknown>) {
    if (selection === null) return;

    const scope = sessionResets.scope();
    const attempt = { dismissed: false };

    const earlier = reasons.current.get(selection.id);

    // Without an id it would dismiss every toast.
    if (earlier !== undefined) toast.dismiss(earlier);

    pending.current = attempt;
    setProblem(null);
    setBusy(true);

    let message: string | null = null;

    try {
      await write(selection);
    } catch (error) {
      const failure = toApiError(error);

      message =
        failure.kind === "versionConflict"
          ? "This evidence changed. Review it before removing it."
          : writeProblem(failure, "evidence");
    }

    // A session reset mid-removal must not leave the confirmation disabled, but a newer
    // attempt keeps its own busy state.
    if (pending.current === attempt) {
      pending.current = null;
      setBusy(false);
    }

    if (!scope.current) return;

    if (message !== null) {
      // Reads it out, and stays if the failure takes the entry and its section.
      const toastId = toast.error(message, { duration: reasonTime });

      reasons.current.set(selection.id, toastId);

      // Another question may be open by the time a dismissed try fails.
      if (!attempt.dismissed) setProblem({ message, toastId });
    } else if (attempt.dismissed) toast.success(successMessage);
  }

  return {
    selection,
    open,
    busy,
    /** Why the last try failed, for as long as the question is open. */
    problem: problem?.message ?? null,
    remove,
    handleDismiss: () => {
      if (pending.current !== null) pending.current.dismissed = true;

      // Starts the time of the same toast again, or shows it again.
      if (problem !== null)
        toast.error(problem.message, {
          id: problem.toastId,
          duration: reasonTime,
        });

      setSelection(null);
    },
    handleRestoreFocus: (event: Event) => {
      event.preventDefault();

      const target = focus.current;

      focus.current = null;

      if (target === null) return;

      const active = document.activeElement;
      const dialog = event.target;

      if (
        active !== document.body &&
        active?.isConnected &&
        !(dialog instanceof Node && dialog.contains(active))
      )
        return;

      if (target.opener.isConnected && !target.opener.disabled)
        target.opener.focus();
      else focusFallback(target.neighbours);
    },
  };
}
