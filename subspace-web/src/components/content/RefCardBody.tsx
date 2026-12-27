import { Avatar } from "@/components/patterns/Avatar.tsx";

import { refCardContent } from "./ref-card-content.ts";
import { RefKindMark } from "./RefKindMark.tsx";

import type { Ref } from "react";
import type { ResolvedRef } from "@/integrations/refs/types.ts";

export interface RefCardBodyProps {
  readonly target: ResolvedRef;
  /** The revision the text names, if any. */
  readonly revision: number | null;
  readonly titleId: string;
  readonly lineId: string;
  /**
   * The sheet's title is its dialog's heading; the floating card's is a
   * paragraph, as a tooltip is read as the tile's description.
   */
  readonly titleAs: "h2" | "p";
  /** The sheet moves focus to the title. */
  readonly titleRef?: Ref<HTMLHeadingElement>;
}

const TITLE =
  "mt-1.5 text-sm leading-snug font-semibold text-strong outline-none";

/**
 * The inside of a reference card and sheet: key and badge, title, an
 * optional line and an optional footer with avatar, byline and age.
 */
export function RefCardBody({
  target,
  revision,
  titleId,
  lineId,
  titleAs,
  titleRef,
}: RefCardBodyProps) {
  const content = refCardContent(target, revision);
  const { footer } = content;

  return (
    <>
      <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground tabular-nums">
        <span className="truncate">{content.meta}</span>
        <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line px-1.5 py-px text-foreground">
          <RefKindMark target={target} />
          {content.badge}
        </span>
      </div>
      {titleAs === "h2" ? (
        <h2 id={titleId} ref={titleRef} tabIndex={-1} className={TITLE}>
          {content.title}
        </h2>
      ) : (
        <p id={titleId} className={TITLE}>
          {content.title}
        </p>
      )}
      {content.line === null ? null : (
        <p
          id={lineId}
          className="mt-1 line-clamp-3 break-words text-muted-foreground"
        >
          {content.line}
        </p>
      )}
      {footer === null ? null : (
        <div className="mt-2.5 flex items-center gap-2 text-xs text-muted-foreground">
          {footer.avatar === "none" ? null : (
            <Avatar
              name={footer.avatar?.name ?? null}
              kind={footer.avatar?.agent === true ? "agent" : "human"}
              size="sm"
              decorative
            />
          )}
          <span className="min-w-0 truncate">{footer.byline}</span>
          <time className="ml-auto shrink-0" dateTime={footer.time.value}>
            {footer.time.text}
          </time>
        </div>
      )}
    </>
  );
}
