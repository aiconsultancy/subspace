import { RefLink } from "@/components/content/RefLink.tsx";
import { Button, buttonVariants } from "@/components/ui/button.tsx";

import { answeredInChannel, requestTarget } from "./requests.ts";

import type { ChannelRequest } from "@/integrations/channels/types.ts";

const labels = {
  decision: "View decision",
  issue: "View issue",
  pullRequest: "View pull request",
};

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

  return (
    <RefLink
      kind={target.kind}
      refKey={target.key}
      revision={null}
      className={buttonVariants({
        variant,
        className: "self-start max-md:h-11",
      })}
    >
      {labels[target.kind]}
    </RefLink>
  );
}
