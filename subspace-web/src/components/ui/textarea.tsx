import * as React from "react";
import { cn } from "cn";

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

export { Textarea };
