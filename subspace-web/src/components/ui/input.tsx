import * as React from "react";
import { cn } from "cn";

// The input, textarea and native select share this one file (shadcn/ui
// gives each its own) so that pages load them as one chunk: every chunk
// adds its name to the entry bundle, which is on a tight budget.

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

// Edited from the shadcn/ui output for the app's density and focus ring:
// 14 px text, the theme's background, the outline focus ring the app uses
// everywhere, and `danger` for an invalid value. It keeps its `rows`
// height: it does not grow with its content.
function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex w-full min-w-0 rounded-md border border-input bg-background px-2.5 py-2 text-sm leading-relaxed break-words text-foreground outline-none placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring disabled:opacity-60 read-only:opacity-80 aria-invalid:border-danger",
        className,
      )}
      {...props}
    />
  );
}

// Edited from the shadcn/ui output: the browser's own select (its arrow
// and menu), with no wrapper, so layout classes go straight on it. It is
// 32 px tall with 14 px text, the theme's background, the outline focus
// ring the app uses everywhere and `danger` for an invalid value.
function NativeSelect({ className, ...props }: React.ComponentProps<"select">) {
  return (
    <select
      data-slot="native-select"
      className={cn(
        "h-8 max-w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm text-foreground outline-none disabled:opacity-60",
        "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring",
        "aria-invalid:border-danger",
        className,
      )}
      {...props}
    />
  );
}

export { Input, NativeSelect, Textarea };
