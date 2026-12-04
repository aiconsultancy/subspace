import { cn } from "cn";

import { Icon } from "./Icon.tsx";

import type { ReactNode } from "react";

export interface CalloutProps {
  /** Info is a note; warning and error are alerts. */
  readonly tone: "info" | "warning" | "error";
  readonly title?: string;
  readonly children: ReactNode;
  /** Override the role: "note" inside a live region that announces it. */
  readonly role?: "alert" | "note";
  readonly className?: string;
}

const tones = {
  info: "border-info/40 bg-info/10",
  warning: "border-warning/45 bg-warning/12",
  error: "border-danger/45 bg-danger/10",
} as const;

const iconTones = {
  info: "text-info",
  warning: "text-warning",
  error: "text-danger",
} as const;

/** A boxed message: a notice, a warning or an error. */
export function Callout({
  tone,
  title,
  children,
  role,
  className,
}: CalloutProps) {
  return (
    <div
      role={role ?? (tone === "info" ? "note" : "alert")}
      className={cn(
        "flex gap-2.5 rounded-lg border px-3 py-2.5",
        tones[tone],
        className,
      )}
    >
      <Icon
        name={tone === "info" ? "info" : "alert"}
        className={cn("mt-0.5 shrink-0", iconTones[tone])}
      />
      <div className="flex min-w-0 flex-col gap-0.5">
        {title === undefined ? null : (
          <p className="font-semibold text-strong">{title}</p>
        )}
        <div>{children}</div>
      </div>
    </div>
  );
}
