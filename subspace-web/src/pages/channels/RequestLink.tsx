import { Link } from "@tanstack/react-router";

import { Button, buttonVariants } from "@/components/ui/button.tsx";

import { answeredInChannel, requestTarget } from "./requests.ts";

import type { ChannelRequest } from "@/integrations/channels/types.ts";

/**
 * Opens what a request is about. Opening never answers or clears it. A
 * question answered in the channel has no button: the web app cannot
 * reply yet.
 */
export function RequestLink({
  request,
  variant,
}: {
  readonly request: ChannelRequest;
  readonly variant: "default" | "outline";
}) {
  if (answeredInChannel(request)) return null;

  const target = requestTarget(request);

  if (target === null)
    return (
      <Button disabled variant={variant} className="self-start">
        Request unavailable
      </Button>
    );

  const className = buttonVariants({
    variant,
    className: "self-start max-md:h-11",
  });

  switch (target.kind) {
    case "decision": {
      return (
        <Link
          to="/decisions/$decisionId"
          params={{ decisionId: target.key }}
          className={className}
        >
          View decision
        </Link>
      );
    }

    case "issue": {
      return (
        <Link
          to="/issues/$issueKey"
          params={{ issueKey: target.key }}
          className={className}
        >
          View issue
        </Link>
      );
    }

    case "pullRequest": {
      return (
        <a
          href={target.url}
          target="_blank"
          rel="noreferrer"
          className={className}
        >
          View pull request
        </a>
      );
    }
  }
}
