import { cn } from "cn";
import { useEffect, useId, useRef } from "react";

import { REF_CARD_ID, refCards } from "./ref-card-store.ts";
import { RefCardFloat } from "./RefCardFloat.tsx";
import { RefKindMark } from "./RefKindMark.tsx";
import { RefLink } from "./RefLink.tsx";
import { RefSheet } from "./RefSheet.tsx";
import { useHoverCardTrigger } from "./use-hover-card-trigger.ts";
import { useOnNavigate } from "./use-on-navigate.ts";

import type { MouseEvent, SyntheticEvent } from "react";
import type { ResolvedRef } from "@/integrations/refs/types.ts";

export interface RefTileProps {
  readonly target: ResolvedRef;
  /** The key as written, revision included. */
  readonly label: string;
  /** The document revision the text names, if any. */
  readonly revision: number | null;
  readonly tabIndex?: number | undefined;
}

const TILE_CLASSES =
  "ref-tile mx-px inline-flex gap-1 rounded-[5px] bg-link/8 px-[5px] align-baseline leading-[inherit] font-semibold text-link no-underline hover:bg-link/14 hover:text-link-hover hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring";

const ONE_LINE = "items-center whitespace-nowrap";

/**
 * A pull request's name can be wider than a phone: it breaks, and its mark
 * stays on the first line. In a table, which scrolls inside itself, it stays
 * whole, or its column would shrink to a few letters.
 */
const WRAPPING =
  "max-w-[calc(100%-2px)] items-start wrap-anywhere whitespace-normal *:first:h-lh in-[.markdown-table-scroll]:whitespace-nowrap";

/**
 * A resolved key: a link with its mark and label. Hovering it with a
 * mouse or pen, or focusing it from the keyboard, opens its card; a tap
 * opens the card as a sheet instead of following the link.
 */
export function RefTile({ target, label, revision, tabIndex }: RefTileProps) {
  const tile = useId();

  const { mode, triggerRef } = useHoverCardTrigger(refCards, tile, REF_CARD_ID);

  const link = useRef<HTMLAnchorElement>(null);
  const pointer = useRef<string>("mouse");

  useOnNavigate(mode !== null, () => {
    refCards.close(tile);
  });

  useEffect(() => {
    if (mode === null || mode === "sheet") return;

    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;

      // Consumed, so a dialog underneath does not close on the same press.
      event.preventDefault();
      event.stopPropagation();
      refCards.close(tile);
    }

    function onTouch(event: globalThis.PointerEvent) {
      if (event.pointerType === "touch") refCards.close(tile);
    }

    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onTouch, true);

    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onTouch, true);
    };
  }, [mode, tile]);

  // The card and sheet render inside this tile's React tree, so their
  // Events bubble here too; only the link's own events count.
  function fromLink(event: SyntheticEvent) {
    return (
      event.target instanceof Node &&
      link.current?.contains(event.target) === true
    );
  }

  function onClickCapture(event: MouseEvent) {
    if (!fromLink(event)) return;

    if (pointer.current === "touch") {
      event.preventDefault();
      refCards.open(tile, "sheet");

      return;
    }

    refCards.close(tile);
  }

  function closeSheet() {
    refCards.close(tile);
    link.current?.focus();
  }

  return (
    <span
      ref={triggerRef}
      onPointerDownCapture={(event) => {
        if (fromLink(event)) pointer.current = event.pointerType;
      }}
      onClickCapture={onClickCapture}
    >
      <RefLink
        kind={target.kind}
        refKey={target.key}
        revision={revision}
        linkRef={link}
        describedBy={
          mode === "focus" || mode === "hover" ? REF_CARD_ID : undefined
        }
        tabIndex={tabIndex}
        className={cn(
          TILE_CLASSES,
          target.kind === "pullRequest" ? WRAPPING : ONE_LINE,
        )}
      >
        <RefKindMark target={target} />
        {label}
      </RefLink>
      {mode === "focus" || mode === "hover" ? (
        <RefCardFloat
          tile={tile}
          mode={mode}
          target={target}
          revision={revision}
          anchor={link}
        />
      ) : null}
      {mode === "sheet" ? (
        <RefSheet target={target} revision={revision} onClose={closeSheet} />
      ) : null}
    </span>
  );
}
