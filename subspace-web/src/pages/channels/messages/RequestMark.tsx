import { Icon } from "@/components/patterns/Icon.tsx";

import type { RequestState } from "./request-label.ts";

const icons = {
  done: { name: "check", tone: "text-success" },
  failed: { name: "alert", tone: "text-destructive" },
  quiet: { name: "clock", tone: "text-muted-foreground" },
} as const;

/** How a request stands, at a glance; the words beside it say the same. */
export function RequestMark({ state }: { readonly state: RequestState }) {
  if (state === "running")
    return (
      <span
        aria-hidden="true"
        className="mx-px size-3 shrink-0 rounded-full border-2 border-line border-t-primary motion-safe:animate-spin"
      />
    );

  const { name, tone } = icons[state];

  return <Icon name={name} size={14} className={`shrink-0 ${tone}`} />;
}
