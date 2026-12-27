import { StatusHeadline } from "./StatusHeadline.tsx";

import type { Channel } from "./channels.ts";

/** A channel whose officer has not written yet. */
export function NoStatus({ channel }: { readonly channel: Channel }) {
  return (
    <div className="flex flex-col gap-3">
      <StatusHeadline text="No status yet" />
      <p>{channel.officer ?? channel.name} has not posted a status.</p>
    </div>
  );
}
