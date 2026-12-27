import { RequestHeading } from "./RequestHeading.tsx";
import { StatusHeadline } from "./StatusHeadline.tsx";
import { StatusText } from "./StatusText.tsx";

import type {
  ChannelBriefing,
  ChannelRequest,
} from "@/integrations/channels/types.ts";

export interface StatusNewsProps {
  readonly briefing: ChannelBriefing | null;
  readonly lead: ChannelRequest | undefined;
}

/** The request a status leads with, then what the officer wrote. */
export function StatusNews({ briefing, lead }: StatusNewsProps) {
  return (
    <>
      {lead === undefined ? (
        <StatusHeadline text={briefing?.headline ?? "No status yet"} />
      ) : (
        <RequestHeading request={lead} lead />
      )}
      {briefing === null ? null : (
        <>
          {lead === undefined ? null : <StatusText text={briefing.headline} />}
          <StatusText text={briefing.body} />
          <StatusText text={briefing.nextStep} />
        </>
      )}
    </>
  );
}
