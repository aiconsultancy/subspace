import { requestKicker } from "./requests.ts";

import type { ChannelRequest } from "@/integrations/channels/types.ts";

export interface RequestHeadingProps {
  readonly request: ChannelRequest;
}

/** What a request asks for, and its title. */
export function RequestHeading({ request }: RequestHeadingProps) {
  return (
    <>
      <p className="font-semibold break-words text-primary">
        {requestKicker(request)}
      </p>
      <h3 className="font-semibold break-words text-strong">{request.title}</h3>
    </>
  );
}
