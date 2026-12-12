import { useEffectEvent, useLayoutEffect, useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

export interface EvidenceRemovalConfirmation {
  readonly opener: HTMLButtonElement;
  readonly status: "open" | "dismissed" | "removed" | "removedAfterDismissal";
}

export function closeEvidenceRemoval<T extends EvidenceRemovalConfirmation>(
  current: T | null,
  selected: T,
  removed: boolean,
): T | null {
  if (current === selected && current.status === "open")
    return { ...current, status: removed ? "removed" : "dismissed" };

  if (
    removed &&
    current?.status === "dismissed" &&
    current.opener === selected.opener
  )
    return { ...current, status: "removedAfterDismissal" };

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
    selection?.status === "removedAfterDismissal" && !present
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

/** Keeps a confirmation busy until the write settles and reports failures. */
export function useIssueEvidenceRemoval() {
  const { sessionResets } = useServices();
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function remove(write: () => Promise<unknown>) {
    const scope = sessionResets.scope();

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

    if (!scope.current) return false;

    setProblem(message);

    return message === null;
  }

  return { busy, problem, remove };
}
