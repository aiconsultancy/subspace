import { requestCount } from "./requests.ts";

/** How many requests a row holds; nothing for none. */
export function RequestCount({ count }: { readonly count: number }) {
  return count === 0 ? null : (
    <span className="text-xs font-semibold text-primary">
      <span aria-hidden="true">{count}</span>
      <span className="sr-only">{`, ${requestCount(count)}`}</span>
    </span>
  );
}
