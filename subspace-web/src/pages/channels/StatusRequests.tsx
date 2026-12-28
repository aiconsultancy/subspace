import { useState } from "react";

import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";

import { RequestHeading } from "./RequestHeading.tsx";
import { RequestLink } from "./RequestLink.tsx";

import type { ChannelRequest } from "@/integrations/channels/types.ts";

/** More requests than this fold behind "View all". */
const inlineRequests = 3;

export interface StatusRequestsProps {
  /** In order; the status has already shown the first one. */
  readonly requests: readonly ChannelRequest[];
}

/** The requests after the first one. */
export function StatusRequests({ requests }: StatusRequestsProps) {
  const [expanded, setExpanded] = useState(false);
  const others = requests.slice(1);
  const folds = requests.length > inlineRequests;

  return (
    <>
      {folds ? (
        <Button
          variant="ghost"
          className="-ml-3 self-start text-muted-foreground max-md:h-11"
          aria-expanded={expanded}
          onClick={() => {
            setExpanded(!expanded);
          }}
        >
          <Icon name="inbox" />
          {expanded ? "Show fewer" : `View all (${requests.length})`}
        </Button>
      ) : null}
      {!folds || expanded
        ? others.map((request) => (
            <div
              key={request.id}
              className="flex flex-col gap-2 border-t border-line pt-4"
            >
              <RequestHeading request={request} />
              <RequestLink request={request} variant="outline" />
            </div>
          ))
        : null}
    </>
  );
}
