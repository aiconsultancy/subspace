import { Link } from "@tanstack/react-router";

import { buttonVariants } from "@/components/ui/button.tsx";

import { StatusHeadline } from "./StatusHeadline.tsx";

import type { Channel } from "./channels.ts";

/** A channel whose officer has not written yet. */
export function NoStatus({ channel }: { readonly channel: Channel }) {
  return (
    <div className="flex flex-col gap-3">
      <StatusHeadline text="Waiting for the first briefing" />
      <p>
        No report has arrived from {channel.officer ?? channel.name}. Check
        messages for recent activity.
      </p>
      <Link
        to="."
        search={(previous) => ({ ...previous, tab: "messages" })}
        className={buttonVariants({
          variant: "outline",
          className: "self-start max-md:h-11",
        })}
      >
        Open messages
      </Link>
    </div>
  );
}
