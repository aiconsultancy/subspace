import { Link } from "@tanstack/react-router";

import { Icon } from "@/components/patterns/Icon.tsx";

import { commsLinkId } from "./channel-focus.ts";
import { commsCountText } from "./comms-count.ts";
import { listRowClass } from "./list-row.ts";
import { RowCount } from "./RowCount.tsx";

import type { CommsCount } from "./comms-count.ts";

/** The list's way to Comms, with all that waits for the person there. */
export function CommsLink({ count }: { readonly count: CommsCount }) {
  return (
    <Link
      id={commsLinkId}
      to="/channels/comms"
      activeOptions={{ includeSearch: false }}
      className={listRowClass}
    >
      <Icon name="inbox" className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">Comms</span>
      <RowCount count={count.total} words={commsCountText(count)} />
    </Link>
  );
}
