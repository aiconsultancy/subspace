import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { Icon } from "@/components/patterns/Icon.tsx";

import type { ReactNode } from "react";
import type { IconName } from "@/components/patterns/Icon.tsx";

export interface RailItemProps {
  readonly to: string;
  readonly search?: Readonly<Record<string, string>> | undefined;
  readonly label: string;
  readonly collapsedLabel?: string | undefined;
  readonly icon: IconName;
  readonly active: boolean;
  readonly collapsed: boolean;
  /** A count pill at the end of the row (hidden when collapsed). */
  readonly badge?: ReactNode;
  readonly onNavigate?: () => void;
}

/** One link in the rail: icon and label, a tooltip when collapsed. */
export function RailItem({
  to,
  search,
  label,
  collapsedLabel,
  icon,
  active,
  collapsed,
  badge,
  onNavigate,
}: RailItemProps) {
  return (
    <li>
      <Link
        to={to}
        search={search ?? {}}
        activeOptions={{ exact: true, includeSearch: true }}
        aria-current={active ? "page" : undefined}
        aria-label={collapsed ? collapsedLabel : undefined}
        title={collapsed ? (collapsedLabel ?? label) : undefined}
        onClick={onNavigate}
        className={cn(
          "flex h-8 items-center gap-2.5 rounded-md px-2 text-foreground no-underline hover:bg-foreground/8 hover:no-underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring",
          active && "bg-select font-semibold text-strong hover:bg-select",
          collapsed && "justify-center",
        )}
      >
        <Icon name={icon} className="shrink-0" />
        <span className={cn("min-w-0 flex-1 truncate", collapsed && "sr-only")}>
          {label}
        </span>
        {collapsed || badge === undefined ? null : badge}
      </Link>
    </li>
  );
}
