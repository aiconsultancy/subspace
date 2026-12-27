import { useState } from "react";

import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";

import { RequestHeading } from "./RequestHeading.tsx";
import { RequestLink } from "./RequestLink.tsx";

import type { ChannelRequest } from "@/integrations/channels/types.ts";

/** More requests than this fold behind "View all". */
const inlineRequests = 3;

export interface StatusRequestsProps {
  /** In order; the status has already shown the first one's title. */
  readonly requests: readonly ChannelRequest[];
}

/** The first request's button, then the other requests. */
export function StatusRequests({ requests }: StatusRequestsProps) {
  const [expanded, setExpanded] = useState(false);
  const [lead, ...others] = requests;
  const folds = requests.length > inlineRequests;

  if (lead === undefined) return null;

  return (
    <>
      <RequestLink request={lead} variant="default" />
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
