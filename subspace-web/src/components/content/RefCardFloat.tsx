import {
  use,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { REF_CARD_ID, refCards } from "./ref-card-store.ts";
import { RefCardHostContext } from "./ref-card-host.ts";
import { isInViewport, placeRefCard } from "./ref-card-position.ts";
import { RefCardBody } from "./RefCardBody.tsx";

import type { RefObject } from "react";
import type { CardPlace } from "./ref-card-position.ts";
import type { ResolvedRef } from "@/integrations/refs/types.ts";

export interface RefCardFloatProps {
  readonly tile: string;
  readonly mode: "focus" | "hover";
  readonly target: ResolvedRef;
  readonly revision: number | null;
  readonly anchor: RefObject<HTMLElement | null>;
}

function viewport() {
  return {
    width: document.documentElement.clientWidth,
    height: document.documentElement.clientHeight,
  };
}

/**
 * The floating reference card, on `<body>`, or in the file viewer's dialog
 * for a tile inside it (the page under a modal dialog is inert and
 * covered). A hover card closes when the page scrolls; a focus card
 * follows its tile and closes once the tile leaves the viewport.
 */
export function RefCardFloat({
  tile,
  mode,
  target,
  revision,
  anchor,
}: RefCardFloatProps) {
  const card = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<CardPlace | null>(null);
  const host = use(RefCardHostContext) ?? document.body;
  const ids = useId();

  useLayoutEffect(() => {
    function reposition() {
      const tileBox = anchor.current?.getBoundingClientRect();
      const element = card.current;

      if (tileBox === undefined || element === null) return;

      if (!isInViewport(tileBox, viewport())) {
        refCards.close(tile);

        return;
      }

      setPlace(
        placeRefCard(
          tileBox,
          { width: element.offsetWidth, height: element.offsetHeight },
          viewport(),
        ),
      );
    }

    reposition();

    function onScroll(event: Event) {
      if (event.target instanceof Node && card.current?.contains(event.target))
        return;

      if (mode === "hover") refCards.close(tile);
      else reposition();
    }

    globalThis.addEventListener("scroll", onScroll, true);
    globalThis.addEventListener("resize", reposition);

    return () => {
      globalThis.removeEventListener("scroll", onScroll, true);
      globalThis.removeEventListener("resize", reposition);
    };
  }, [anchor, mode, tile]);

  useEffect(
    () => () => {
      refCards.keep(tile);
    },
    [tile],
  );

  return createPortal(
    <div
      ref={card}
      id={REF_CARD_ID}
      role="tooltip"
      onPointerEnter={() => {
        refCards.keep(tile);
      }}
      onPointerLeave={() => {
        refCards.leave(tile);
      }}
      style={
        place === null
          ? { top: 0, left: 0, visibility: "hidden" }
          : { top: place.top, left: place.left }
      }
      className="fixed z-50 max-h-[min(60vh,24rem)] w-[min(360px,100vw-32px)] overflow-y-auto rounded-[10px] border border-line bg-popover px-3.5 py-3 text-[13px] text-popover-foreground shadow-xl dark:shadow-2xl"
    >
      <RefCardBody
        titleAs="p"
        target={target}
        revision={revision}
        titleId={`${ids}-title`}
        lineId={`${ids}-line`}
      />
    </div>,
    host,
  );
}
