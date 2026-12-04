import * as React from "react";
import { cn } from "cn";

// Edited from the shadcn/ui output for the app's density and focus ring:
// 32 px tall, 14 px text, the theme's background, the outline focus ring
// the app uses everywhere, and `danger` for an invalid value; no file
// input or selection styles, which the app does not use.
function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "h-8 w-full min-w-0 rounded-md border border-input bg-background px-2.5 py-1 text-sm text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-60",
        "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring",
        "aria-invalid:border-danger",
        className,
      )}
      {...props}
    />
  );
}

export { Input };
