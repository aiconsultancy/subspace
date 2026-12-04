import { useEffect, useId, useRef } from "react";

import {
  REF_CARD_ID,
  closeRefCard,
  openRefCard,
  scheduleRefCardClose,
  useRefCard,
} from "./ref-card-store.ts";
import { RefCardFloat } from "./RefCardFloat.tsx";
import { RefKindMark } from "./RefKindMark.tsx";
import { RefLink } from "./RefLink.tsx";
import { RefSheet } from "./RefSheet.tsx";
import { useOnNavigate } from "./use-on-navigate.ts";

import type { MouseEvent, PointerEvent, SyntheticEvent } from "react";
import type { ResolvedRef } from "@/integrations/refs/types.ts";

export interface RefTileProps {
  readonly target: ResolvedRef;
  /** The key as written, revision included. */
  readonly label: string;
  /** The document revision the text names, if any. */
  readonly revision: number | null;
}

const TILE_CLASSES =
  "ref-tile mx-px inline-flex items-center gap-1 rounded-[5px] bg-link/8 px-[5px] align-baseline leading-[inherit] font-semibold whitespace-nowrap text-link no-underline hover:bg-link/14 hover:text-link-hover hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring";

/** True when the focus came from the keyboard, not a click or tap. */
function focusIsVisible(element: Element) {
  try {
    return element.matches(":focus-visible");
  } catch {
    return true;
  }
}

/**
 * A resolved key: a link with its mark and label. Hovering it with a
 * mouse or pen, or focusing it from the keyboard, opens its card; a tap
 * opens the card as a sheet instead of following the link.
 */
export function RefTile({ target, label, revision }: RefTileProps) {
  const tile = useId();
  const open = useRefCard();
  const mode = open?.tile === tile ? open.mode : null;
  const link = useRef<HTMLAnchorElement>(null);
  const pointer = useRef<string>("mouse");

  useEffect(
    () => () => {
      closeRefCard(tile);
    },
    [tile],
  );

  useOnNavigate(mode !== null, () => {
    closeRefCard(tile);
  });

  useEffect(() => {
    if (mode === null || mode === "sheet") return;

    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;

      // Consumed, so a dialog underneath does not close on the same press.
      event.preventDefault();
      event.stopPropagation();
      closeRefCard(tile);
    }

    function onTouch(event: globalThis.PointerEvent) {
      if (event.pointerType === "touch") closeRefCard(tile);
    }

    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onTouch, true);

    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onTouch, true);
    };
  }, [mode, tile]);

  function onPointerEnter(event: PointerEvent) {
    if (event.pointerType !== "touch") openRefCard(tile, "hover");
  }

  function onPointerLeave(event: PointerEvent) {
    if (event.pointerType !== "touch") scheduleRefCardClose(tile);
  }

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
      openRefCard(tile, "sheet");

      return;
    }

    closeRefCard(tile);
  }

  function closeSheet() {
    closeRefCard(tile);
    link.current?.focus();
  }

  return (
    <span
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onPointerDownCapture={(event) => {
        if (fromLink(event)) pointer.current = event.pointerType;
      }}
      onClickCapture={onClickCapture}
      onFocus={(event) => {
        if (fromLink(event) && focusIsVisible(event.target))
          openRefCard(tile, "focus");
      }}
      onBlur={(event) => {
        if (fromLink(event) && mode === "focus") closeRefCard(tile);
      }}
    >
      <RefLink
        kind={target.kind}
        refKey={target.key}
        revision={revision}
        linkRef={link}
        describedBy={
          mode === "focus" || mode === "hover" ? REF_CARD_ID : undefined
        }
        className={TILE_CLASSES}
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
