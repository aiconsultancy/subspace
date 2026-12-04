import { useSyncExternalStore } from "react";
import { Toaster as Sonner } from "sonner";

import { themeStore } from "@/lib/theme.ts";

/**
 * The app's one toast host (sonner), styled from the theme tokens. Call
 * `toast(...)` from "sonner" anywhere; mount this once, in the root layout.
 */
export function Toaster() {
  const theme = useSyncExternalStore(
    themeStore.subscribe,
    themeStore.getSnapshot,
  );

  return (
    <Sonner
      theme={theme}
      position="bottom-right"
      toastOptions={{
        classNames: {
          toast:
            "!rounded-lg !border !border-line !bg-popover !text-popover-foreground !shadow-lg",
          description: "!text-muted-foreground",
          actionButton: "!bg-primary !text-primary-foreground",
          cancelButton: "!bg-secondary !text-secondary-foreground",
        },
      }}
    />
  );
}
