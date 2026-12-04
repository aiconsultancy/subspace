"use client";

import * as React from "react";
import { cn } from "cn";
import { Label as LabelPrimitive } from "radix-ui";

// Edited from the shadcn/ui output: the app's field label is 13 px,
// semibold, in the strong text colour.
function Label({
  className,
  ...props
}: React.ComponentProps<typeof LabelPrimitive.Root>) {
  return (
    <LabelPrimitive.Root
      data-slot="label"
      className={cn(
        "flex items-center gap-2 text-[13px] leading-snug font-semibold text-strong",
        className,
      )}
      {...props}
    />
  );
}

export { Label };
