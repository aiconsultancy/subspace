import { RefLink } from "@/components/content/RefLink.tsx";
import { Button, buttonVariants } from "@/components/ui/button.tsx";

import { answeredInChannel, requestTarget } from "./requests.ts";

import type { ChannelRequest } from "@/integrations/channels/types.ts";

const placement = "self-start max-md:h-11 md:self-center";

const labels = {
  decision: "View decision",
  issue: "View issue",
  pullRequest: "View pull request",
};

/**
 * Opens what a request is about. Opening never answers or clears it. A
 * question answered in the channel has no record to open, and so no button.
 */
export function RequestLink({ request }: { readonly request: ChannelRequest }) {
  if (answeredInChannel(request)) return null;

  const target = requestTarget(request);

  if (target === null)
    return (
      <Button disabled variant="outline" className={placement}>
        Request unavailable
      </Button>
    );

  return (
    <RefLink
      kind={target.kind}
      refKey={target.key}
      revision={null}
      className={buttonVariants({
        variant: "outline",
        className: placement,
      })}
    >
      {labels[target.kind]}
    </RefLink>
  );
}
