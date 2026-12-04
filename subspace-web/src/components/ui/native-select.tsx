import * as React from "react";
import { cn } from "cn";

// Edited from the shadcn/ui output: the browser's own select (its arrow
// and menu), with no wrapper, so layout classes go straight on it. It is
// 32 px tall with 14 px text, the theme's background, the outline focus
// ring the app uses everywhere and `danger` for an invalid value.
function NativeSelect({ className, ...props }: React.ComponentProps<"select">) {
  return (
    <select
      data-slot="native-select"
      className={cn(
        "h-8 min-w-0 rounded-md border border-input bg-background px-2 text-sm text-foreground outline-none disabled:opacity-60",
        "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring",
        "aria-invalid:border-danger",
        className,
      )}
      {...props}
    />
  );
}

export { NativeSelect };
