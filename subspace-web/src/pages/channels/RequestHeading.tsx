import { requestKicker } from "./requests.ts";
import { StatusHeadline } from "./StatusHeadline.tsx";

import type { ChannelRequest } from "@/integrations/channels/types.ts";

export interface RequestHeadingProps {
  readonly request: ChannelRequest;
  /** The request a status leads with. */
  readonly lead?: boolean;
}

/** What a request asks for, and its title. */
export function RequestHeading({ request, lead = false }: RequestHeadingProps) {
  return (
    <>
      <p className="font-semibold break-words text-primary">
        {requestKicker(request)}
      </p>
      {lead ? (
        <StatusHeadline text={request.title} />
      ) : (
        <h3 className="font-semibold break-words text-strong">
          {request.title}
        </h3>
      )}
    </>
  );
}
