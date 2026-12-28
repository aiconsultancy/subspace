import { useBlocker } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

export interface DiscardGuardOptions {
  /** True while there is a filled-in draft that closing would lose. */
  readonly dirty: boolean;
  /** Closes without asking (a drawer; a page has nothing to close). */
  readonly onClose?: () => void;
  /** Clears a draft that outlasts leaving, on a page whose address changes. */
  readonly onDiscard?: () => void;
}

export interface DiscardGuard {
  /** True while the question shows. */
  readonly asking: boolean;
  /** Closes, or asks first when the draft is filled in. */
  readonly handleClose: () => void;
  /** Keeps the draft and stays. */
  readonly handleKeep: () => void;
  /** Drops the draft: closes, or goes where the person was going. */
  readonly handleDiscard: () => void;
}

/**
 * Asks before a filled-in draft is lost: closing (Escape, click-outside,
 * Cancel) or leaving the page shows `DiscardFooter` (or `DiscardDialog`)
 * instead, and the browser asks on closing or reloading the tab. Leave
 * `dirty` false while saving, so a save that navigates is not stopped.
 *
 * ```tsx
 * const guard = useDiscardGuard({ dirty, onClose });
 * <Drawer onOpenChange={(open) => { if (!open) guard.handleClose(); }}
 *   footer={guard.asking ? <DiscardFooter {...} /> : …}>
 * ```
 */
export function useDiscardGuard({
  dirty,
  onClose,
  onDiscard,
}: DiscardGuardOptions): DiscardGuard {
  const [confirming, setConfirming] = useState(false);
  // Set once the draft is discarded: nothing is left to lose until the next one.
  const settled = useRef(false);

  useEffect(() => {
    if (!dirty) settled.current = false;
  }, [dirty]);

  const blocker = useBlocker({
    shouldBlockFn: () => dirty && !settled.current,
    enableBeforeUnload: () => dirty && !settled.current,
    withResolver: true,
  });

  return {
    asking: confirming || blocker.status === "blocked",
    handleClose: () => {
      if (dirty) setConfirming(true);
      else onClose?.();
    },
    handleKeep: () => {
      setConfirming(false);
      blocker.reset?.();
    },
    handleDiscard: () => {
      settled.current = true;
      setConfirming(false);
      onDiscard?.();

      if (blocker.status === "blocked") blocker.proceed();
      else onClose?.();
    },
  };
}
