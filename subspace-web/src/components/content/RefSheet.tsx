import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";

import { buttonVariants } from "@/components/ui/button.tsx";
import { refOpenLabel } from "@/lib/refs/ref-route.ts";

import { refCardContent } from "./ref-card-content.ts";
import { REF_CARD_ID } from "./ref-card-store.ts";
import { RefCardBody } from "./RefCardBody.tsx";
import { RefLink } from "./RefLink.tsx";

import type { KeyboardEvent, MouseEvent } from "react";
import type { ResolvedRef } from "@/integrations/refs/types.ts";

export interface RefSheetProps {
  readonly target: ResolvedRef;
  readonly revision: number | null;
  /** Closes the sheet; the tile takes focus back. */
  readonly onClose: () => void;
}

/**
 * The reference card as a sheet docked at the bottom, for touch: a modal
 * dialog with "Open <key>" and "Close". The rest of the page is inert;
 * focus starts on the title and Tab cycles between the two actions;
 * Escape, Close or a tap outside closes it.
 */
export function RefSheet({ target, revision, onClose }: RefSheetProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const open = useRef<HTMLAnchorElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const ids = useId();
  const hasLine = refCardContent(target, revision).line !== null;

  useEffect(() => {
    const element = dialog.current;

    if (element === null) return;

    if (!element.open) element.showModal();
    title.current?.focus();

    return () => {
      element.close();
    };
  }, []);

  function onKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.key !== "Tab") return;

    const actions = [open.current, close.current].filter(
      (action) => action !== null,
    );

    const at = actions.findIndex((action) =>
      action.isSameNode(document.activeElement),
    );

    const next = event.shiftKey
      ? (at <= 0 ? actions.length : at) - 1
      : (at + 1) % actions.length;

    event.preventDefault();
    actions[next]?.focus();
  }

  // The modal closes first: while it is open the page is inert, and the
  // Tile takes focus back as the sheet goes.
  function dismiss() {
    dialog.current?.close();
    onClose();
  }

  function onBackdrop(event: MouseEvent<HTMLDialogElement>) {
    if (event.target === dialog.current) dismiss();
  }

  return createPortal(
    // Keys and taps on the dialog box itself: Tab cycling and a tap on the backdrop.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/click-events-have-key-events
    <dialog
      ref={dialog}
      id={REF_CARD_ID}
      aria-labelledby={`${ids}-title`}
      aria-describedby={hasLine ? `${ids}-line` : undefined}
      onKeyDown={onKeyDown}
      onClick={onBackdrop}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
      className="fixed top-auto right-[max(12px,env(safe-area-inset-right))] bottom-[max(12px,env(safe-area-inset-bottom))] left-[max(12px,env(safe-area-inset-left))] m-0 max-h-[80vh] w-auto max-w-none flex-col rounded-[10px] border border-line bg-popover p-0 text-[13px] text-popover-foreground shadow-xl backdrop:bg-overlay open:flex"
    >
      <div className="min-h-0 overflow-y-auto px-4 pt-4">
        <RefCardBody
          target={target}
          revision={revision}
          titleId={`${ids}-title`}
          lineId={`${ids}-line`}
          titleAs="h2"
          titleRef={title}
        />
      </div>
      <div className="flex shrink-0 items-center gap-2 p-4 pt-3">
        <RefLink
          kind={target.kind}
          refKey={target.key}
          revision={revision}
          linkRef={open}
          onClick={dismiss}
          className={buttonVariants({ size: "sm" })}
        >
          {refOpenLabel({ kind: target.kind, key: target.key, revision })}
        </RefLink>
        <button
          ref={close}
          type="button"
          onClick={dismiss}
          className={buttonVariants({ size: "sm", variant: "ghost" })}
        >
          Close
        </button>
      </div>
    </dialog>,
    document.body,
  );
}
