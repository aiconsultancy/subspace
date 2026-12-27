import { Link } from "@tanstack/react-router";

import { buttonVariants } from "@/components/ui/button.tsx";

import { StatusHeadline } from "./StatusHeadline.tsx";

import type { Channel } from "./channels.ts";

/** A channel whose officer has not written yet. */
export function NoStatus({ channel }: { readonly channel: Channel }) {
  return (
    <div className="flex flex-col items-start gap-3">
      <StatusHeadline text="No status yet" />
      <p>
        {channel.officer ?? channel.name} has not posted a status. Messages
        still work.
      </p>
      <Link
        to="."
        search={(previous) => ({ ...previous, tab: "messages" })}
        className={buttonVariants({
          variant: "outline",
          className: "max-md:h-11",
        })}
      >
        Open messages
      </Link>
    </div>
  );
}
