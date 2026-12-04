import { cn } from "cn";

import { Icon } from "@/components/patterns/Icon.tsx";

import { LiveStatusRow } from "./LiveStatusRow.tsx";
import { ThemeSwitch } from "./ThemeSwitch.tsx";

export interface RailFootProps {
  readonly collapsed: boolean;
  readonly onSignOut: () => void;
}

/** The bottom of the rail: live status, the dark mode switch, sign out. */
export function RailFoot({ collapsed, onSignOut }: RailFootProps) {
  return (
    <div className="mt-auto flex flex-col gap-0.5 border-t border-line pt-3">
      <LiveStatusRow collapsed={collapsed} />
      <ThemeSwitch collapsed={collapsed} />
      <button
        type="button"
        onClick={onSignOut}
        title={collapsed ? "Sign out" : undefined}
        className={cn(
          "flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-left text-foreground hover:bg-foreground/8 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring",
          collapsed && "justify-center",
        )}
      >
        <Icon name="signOut" className="shrink-0" />
        <span className={cn("truncate", collapsed && "sr-only")}>Sign out</span>
      </button>
    </div>
  );
}
