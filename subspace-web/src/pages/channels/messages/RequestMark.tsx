import { Icon } from "@/components/patterns/Icon.tsx";

import type { RequestState } from "./request-label.ts";

/** How a request stands, at a glance; the words beside it say the same. */
export function RequestMark({ state }: { readonly state: RequestState }) {
  switch (state) {
    case "running": {
      return (
        <span
          aria-hidden="true"
          className="size-3 shrink-0 rounded-full border-2 border-line border-t-primary motion-safe:animate-spin"
        />
      );
    }

    case "done": {
      return <Icon name="check" size={14} className="shrink-0 text-success" />;
    }

    case "failed": {
      return (
        <Icon name="alert" size={14} className="shrink-0 text-destructive" />
      );
    }

    case "quiet": {
      return <Icon name="clock" size={14} className="shrink-0" />;
    }
  }
}
