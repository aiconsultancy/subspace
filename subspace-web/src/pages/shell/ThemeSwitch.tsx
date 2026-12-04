import { cn } from "cn";
import { useSyncExternalStore } from "react";

import { Icon } from "@/components/patterns/Icon.tsx";
import { setTheme, themeStore } from "@/lib/theme.ts";

export interface ThemeSwitchProps {
  readonly collapsed: boolean;
}

/** The "Dark mode" switch in the rail foot; writes `subspace.theme`. */
export function ThemeSwitch({ collapsed }: ThemeSwitchProps) {
  const theme = useSyncExternalStore(
    themeStore.subscribe,
    themeStore.getSnapshot,
  );

  const dark = theme === "dark";

  return (
    <button
      type="button"
      role="switch"
      aria-checked={dark}
      title={collapsed ? "Dark mode" : undefined}
      onClick={() => {
        setTheme(dark ? "light" : "dark");
      }}
      className={cn(
        "flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-left text-foreground hover:bg-foreground/8 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring",
        collapsed && "justify-center",
      )}
    >
      <Icon name="moon" className="shrink-0" />
      <span className={cn("flex-1 truncate", collapsed && "sr-only")}>
        Dark mode
      </span>
      {collapsed ? null : (
        <span
          aria-hidden="true"
          className={cn(
            "relative h-4 w-7 shrink-0 rounded-full transition-colors",
            dark ? "bg-primary" : "bg-input",
          )}
        >
          <span
            className={cn(
              "absolute top-0.5 size-3 rounded-full transition-[left] duration-150",
              dark
                ? "left-3.5 bg-primary-foreground"
                : "left-0.5 bg-background",
            )}
          />
        </span>
      )}
    </button>
  );
}
