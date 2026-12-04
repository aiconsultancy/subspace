import { cn } from "cn";

import { Icon } from "./Icon.tsx";

import type { ReactNode } from "react";
import type { IconName } from "./Icon.tsx";

export interface EmptyStateProps {
  readonly heading: string;
  readonly children?: ReactNode;
  readonly icon?: IconName;
  /** Buttons or links under the text. */
  readonly actions?: ReactNode;
  /** `h3` when the state sits under a section heading; `h2` otherwise. */
  readonly level?: 2 | 3;
  /** Draw its own panel; otherwise it sits inside an existing one. */
  readonly framed?: boolean;
}

/**
 * Nothing to show, and why: an optional icon, a heading, an explanation
 * and optional actions.
 *
 * ```tsx
 * <EmptyState framed icon="compass" heading="This page does not exist" actions={<Button>…</Button>}>
 *   Check the address, or start again from your issues.
 * </EmptyState>
 * ```
 */
export function EmptyState({
  heading,
  children,
  icon,
  actions,
  level = 2,
  framed = false,
}: EmptyStateProps) {
  const Heading = level === 2 ? "h2" : "h3";

  return (
    <div
      className={cn(
        "flex items-start gap-4",
        framed
          ? "rounded-lg border border-line bg-background p-4 sm:p-6"
          : "py-6",
      )}
    >
      {icon === undefined ? null : (
        <Icon
          name={icon}
          size={32}
          className="shrink-0 text-muted-foreground"
        />
      )}
      <div className="flex min-w-0 flex-col gap-1">
        <Heading className="text-heading font-semibold text-strong">
          {heading}
        </Heading>
        {children === undefined ? null : (
          <p className="text-muted-foreground">{children}</p>
        )}
        {actions === undefined ? null : (
          <div className="mt-3 flex flex-wrap gap-2">{actions}</div>
        )}
      </div>
    </div>
  );
}
