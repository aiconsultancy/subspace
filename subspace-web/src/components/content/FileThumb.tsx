import { cn } from "cn";
import { useRef, useState } from "react";

import { useFileBytes } from "@/integrations/files/queries.ts";
import { baseContentType } from "@/lib/files/file-kind.ts";
import { canThumbnail } from "@/lib/files/preview-plan.ts";

import { entryBadge, entryCategory, toneClasses } from "./file-tone.ts";
import { useNearViewport } from "./use-near-viewport.ts";
import { useObjectUrl } from "./use-object-url.ts";

import type { ViewerItem } from "./types.ts";

export interface FileThumbProps {
  readonly item: ViewerItem;
  /** `tile` and `card` are large; `strip` and `header` are small. */
  readonly size: "card" | "header" | "strip" | "tile";
  readonly className?: string;
}

const WIDTHS: Readonly<Record<FileThumbProps["size"], string>> = {
  card: "w-[200px]",
  header: "w-11",
  strip: "w-full",
  tile: "w-full",
};

/**
 * A file's thumbnail: a type card (a tinted 4:3 box with a page glyph and
 * a badge), or for an image up to 3 MiB a real preview, fetched only when
 * it comes near the viewport. Always decorative.
 */
export function FileThumb({ item, size, className }: FileThumbProps) {
  const box = useRef<HTMLDivElement>(null);
  const small = size === "strip" || size === "header";
  const category = entryCategory(item);

  const previewable =
    item.kind === "file" && canThumbnail(item.contentType, item.sizeBytes);

  const near = useNearViewport(box, previewable);
  const url = item.kind === "file" ? item.url : "";
  const bytes = useFileBytes(url, previewable && near);
  const type = item.kind === "file" ? baseContentType(item.contentType) : "";
  const source = useObjectUrl(url, bytes.data?.blob, type);
  const [loaded, setLoaded] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const showImage = source !== null && failed !== source;

  return (
    <div
      ref={box}
      aria-hidden="true"
      className={cn(
        "relative flex aspect-[4/3] shrink-0 items-center justify-center overflow-hidden",
        toneClasses(category),
        WIDTHS[size],
        className,
      )}
    >
      <svg
        viewBox="0 0 30 40"
        className={cn("h-auto", small ? "w-[40%]" : "w-[42%]")}
      >
        <path
          d="M2 2h19l7 7v29H2z"
          className="fill-background stroke-current"
          strokeOpacity={0.45}
          strokeWidth={1.2}
          strokeLinejoin="round"
        />
        <path d="M2.6 2.6h18.2v5H2.6z" className="fill-current" />
        <path
          d="M21 2v7h7"
          className="fill-none stroke-current"
          strokeOpacity={0.45}
          strokeWidth={1.2}
          strokeLinejoin="round"
        />
        {small ? null : (
          <g className="fill-current" fillOpacity={0.22}>
            <rect x="6" y="13" width="17" height="1.6" rx="0.8" />
            <rect x="6" y="17.5" width="14" height="1.6" rx="0.8" />
            <rect x="6" y="22" width="16" height="1.6" rx="0.8" />
          </g>
        )}
      </svg>
      <span
        className={cn(
          "absolute left-1/2 max-w-[90%] -translate-x-1/2 truncate rounded-full bg-current/12 font-bold uppercase",
          small
            ? "bottom-[8%] px-1 text-[8px] leading-[11px]"
            : "bottom-[10%] px-2 text-[11px] leading-4",
        )}
      >
        {entryBadge(item)}
      </span>
      {showImage ? (
        <img
          src={source}
          alt=""
          onLoad={() => {
            setLoaded(source);
          }}
          onError={() => {
            setFailed(source);
          }}
          className={cn(
            "absolute inset-0 size-full object-cover transition-opacity duration-[180ms] motion-reduce:transition-none",
            loaded === source ? "opacity-100" : "opacity-0",
          )}
        />
      ) : null}
    </div>
  );
}
