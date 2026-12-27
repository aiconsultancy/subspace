import type { ReactNode } from "react";

/** Something to know about the messages, above them. */
export function ListNotice({ children }: { readonly children: ReactNode }) {
  return (
    <output className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 border-b border-line px-5 py-2 text-[13px] wrap-anywhere text-muted-foreground">
      {children}
    </output>
  );
}
