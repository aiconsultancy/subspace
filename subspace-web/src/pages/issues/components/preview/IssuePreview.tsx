import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { StateIcon } from "@/components/patterns/StateIcon.tsx";
import { isInViewport } from "@/components/content/ref-card-position.ts";

import { PreviewExcerpt } from "./PreviewExcerpt.tsx";
import { PreviewFacts } from "./PreviewFacts.tsx";
import { placePreview } from "./preview-position.ts";
import {
  PREVIEW_ID,
  closePreview,
  keepPreview,
  leavePreview,
} from "./preview-store.ts";

import type { PreviewPlace } from "./preview-position.ts";
import type { PreviewMode } from "./preview-store.ts";
import type { IssueSummary } from "@/integrations/issues/types.ts";
import type { ParentRef } from "@/pages/issues/tree.ts";

export interface IssuePreviewProps {
  /** The card or row that owns the preview. */
  readonly owner: string;
  readonly mode: PreviewMode;
  readonly issue: IssueSummary;
  readonly parent: ParentRef | null;
  /** The card or row it sits beside. */
  readonly anchor: HTMLElement | null;
}

function viewport() {
  return {
    width: document.documentElement.clientWidth,
    height: document.documentElement.clientHeight,
  };
}

/** 460px wide where the window allows, and never taller than most of it. */
const size = {
  width: "min(460px, 100vw - 32px)",
  maxHeight: "min(80vh, 36rem)",
} as const;

function samePlace(a: PreviewPlace | null, b: PreviewPlace) {
  return a?.top === b.top && a.left === b.left && a.side === b.side;
}

/**
 * The issue preview, beside its card: key and state, title,
 * summary (or the description's opening), then the issue's facts. It is
 * placed again after each render and on scroll and resize, so it follows
 * its card, and closes once the card leaves the viewport.
 */
export function IssuePreview({
  owner,
  mode,
  issue,
  parent,
  anchor,
}: IssuePreviewProps) {
  const card = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<PreviewPlace | null>(null);

  const reposition = useEffectEvent(() => {
    const box = anchor?.getBoundingClientRect();
    const element = card.current;

    if (box === undefined || element === null) return;

    if (!isInViewport(box, viewport())) {
      closePreview(owner);

      return;
    }

    const next = placePreview(
      box,
      { width: element.offsetWidth, height: element.offsetHeight },
      viewport(),
    );

    if (!samePlace(place, next)) setPlace(next);
  });

  useLayoutEffect(() => {
    reposition();
  });

  useEffect(() => {
    function onMove() {
      reposition();
    }

    globalThis.addEventListener("scroll", onMove, true);
    globalThis.addEventListener("resize", onMove);

    return () => {
      globalThis.removeEventListener("scroll", onMove, true);
      globalThis.removeEventListener("resize", onMove);
    };
  }, []);

  // Inside the main landmark, with the rest of the page's content.
  const host = document.querySelector("#main") ?? document.body;

  return createPortal(
    <div
      ref={card}
      id={PREVIEW_ID}
      role="tooltip"
      data-mode={mode}
      data-side={place?.side}
      onPointerEnter={keepPreview}
      onPointerLeave={() => {
        leavePreview(owner);
      }}
      style={{
        ...size,
        ...(place === null
          ? { top: 0, left: 0, visibility: "hidden" }
          : { top: place.top, left: place.left }),
      }}
      className="fixed z-40 flex flex-col gap-3 overflow-y-auto rounded-xl border-2 border-muted-foreground bg-pane p-4 text-[13px] text-foreground shadow-2xl"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-xs text-muted-foreground tabular-nums wrap-anywhere">
          {issue.identifier}
          {issue.type === "tracker" ? " · Tracker" : ""}
        </span>
        <span className="inline-flex items-center gap-1.5 rounded-md border border-line px-1.5 py-0.5 text-xs">
          <span aria-hidden="true" className="flex">
            <StateIcon
              type={issue.state.type}
              name={issue.state.name}
              size={12}
            />
          </span>
          {issue.state.name}
        </span>
      </div>
      <p className="text-[15px] leading-snug font-semibold text-strong wrap-anywhere">
        {issue.title}
      </p>
      <PreviewExcerpt issue={issue} />
      <PreviewFacts issue={issue} parent={parent} />
    </div>,
    host,
  );
}
