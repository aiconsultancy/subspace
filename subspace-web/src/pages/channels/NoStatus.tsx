import { Link } from "@tanstack/react-router";

import { buttonVariants } from "@/components/ui/button.tsx";

import { StatusHeadline } from "./StatusHeadline.tsx";

import type { Channel } from "./channels.ts";

/** The channel has no report available to this reader. */
export function NoStatus({
  channel,
  initial = false,
}: {
  readonly channel: Channel;
  readonly initial?: boolean;
}) {
  return (
    <div className="flex flex-col gap-3">
      <StatusHeadline
        text={
          initial ? "Waiting for the first briefing" : "No briefing available"
        }
      />
      <p>
        {initial
          ? `No report has arrived from ${channel.officer ?? channel.name}. `
          : null}
        Check messages for recent activity.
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
