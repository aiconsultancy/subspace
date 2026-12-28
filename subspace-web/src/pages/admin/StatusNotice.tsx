import { cn } from "cn";

import { Icon } from "@/components/patterns/Icon.tsx";

import type { Ref } from "react";

export type NoticeTone = "success" | "warning" | "error";

export interface Notice {
  readonly tone: NoticeTone;
  readonly text: string;
}

export interface StatusNoticeProps {
  readonly notice: Notice;
  /** Focus lands here after a drawer that changed access closes. */
  readonly ref?: Ref<HTMLOutputElement>;
  readonly className?: string;
}

const tones = {
  success: "border-success/45 bg-success/10",
  warning: "border-warning/45 bg-warning/12",
  error: "border-danger/45 bg-danger/10",
} as const;

const iconTones = {
  success: "text-success",
  warning: "text-warning",
  error: "text-danger",
} as const;

/** The result of a change, announced politely: saved, conflict or refused. */
export function StatusNotice({ notice, ref, className }: StatusNoticeProps) {
  return (
    <output
      ref={ref}
      tabIndex={-1}
      className={cn(
        "flex gap-2.5 rounded-lg border px-3 py-2.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring",
        tones[notice.tone],
        className,
      )}
    >
      <Icon
        name={notice.tone === "success" ? "check" : "alert"}
        className={cn("mt-0.5 shrink-0", iconTones[notice.tone])}
      />
      <p className="wrap-anywhere">{notice.text}</p>
    </output>
  );
}
