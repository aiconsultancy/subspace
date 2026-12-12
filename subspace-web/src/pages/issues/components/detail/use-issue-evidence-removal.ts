import { useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { useServices } from "@/app/services-context.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

export interface EvidenceRemovalConfirmation {
  readonly targetId: string;
  readonly opener: HTMLButtonElement;
  readonly status:
    | "open"
    | "dismissed"
    | "removed"
    | "removedWithFocusedOpener";
}

export function closeEvidenceRemoval<T extends EvidenceRemovalConfirmation>(
  current: T | null,
  selected: T,
  result: "dismissed" | { readonly openerHadFocus: boolean },
): T | null {
  if (result === "dismissed")
    return current === selected && current.status === "open"
      ? { ...current, status: "dismissed" }
      : current;

  if (
    current === null ||
    (current.opener !== selected.opener &&
      current.targetId !== selected.targetId)
  )
    return current;

  if (current.status === "open") return { ...current, status: "removed" };

  if (current.status === "dismissed")
    return {
      ...current,
      status: result.openerHadFocus ? "removedWithFocusedOpener" : "removed",
    };

  return current;
}

/** Restores focus on dialog close and when a dismissed removal takes it away. */
export function useEvidenceRemovalFocus(
  selection: EvidenceRemovalConfirmation | null,
  present: boolean,
  fallback: () => void,
) {
  const focusFallback = useEffectEvent(fallback);

  const removedOpener =
    selection?.status === "removedWithFocusedOpener" && !present
      ? selection.opener
      : undefined;

  useLayoutEffect(() => {
    if (removedOpener === undefined) return;

    const active = document.activeElement;

    if (
      active === document.body ||
      (active === removedOpener && !removedOpener.isConnected)
    )
      focusFallback();
  }, [removedOpener]);

  return (event: Event) => {
    event.preventDefault();

    if (
      (selection?.status === "open" || selection?.status === "dismissed") &&
      selection.opener.isConnected &&
      !selection.opener.disabled
    )
      selection.opener.focus();
    else fallback();
  };
}

/** Keeps a confirmation busy until the write settles and reports its result. */
export function useIssueEvidenceRemoval(successMessage: string) {
  const { sessionResets } = useServices();
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const dismissed = useRef(false);

  function setDismissed(value: boolean) {
    dismissed.current = value;
  }

  async function remove(write: () => Promise<unknown>) {
    const scope = sessionResets.scope();

    setDismissed(false);
    setProblem(null);
    setBusy(true);

    let message: string | null = null;

    try {
      await write();
    } catch (error) {
      const failure = toApiError(error);

      message =
        failure.kind === "versionConflict"
          ? "This evidence changed. Review it before removing it."
          : writeProblem(failure, "evidence");
    }

    setBusy(false);

    if (!scope.current) return;

    setProblem(message);

    if (message === null && dismissed.current) toast.success(successMessage);
  }

  return { busy, problem, remove, setDismissed };
}
