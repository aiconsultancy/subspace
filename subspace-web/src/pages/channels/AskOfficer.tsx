import { getRouteApi } from "@tanstack/react-router";

import { useServices } from "@/app/services-context.ts";
import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";
import { chatDraftKey, chatDraftsFor } from "@/integrations/chat/drafts.ts";

import type { Channel, FleetChannels } from "./channels.ts";

export interface AskOfficerProps {
  readonly fleet: FleetChannels;
  readonly channel: Channel;
  /** The status that is asked about. */
  readonly revision: number;
}

const route = getRouteApi("/_shell/channels/$fleet/$channel");

/** Opens Messages with the start of a question about a status. */
export function AskOfficer({ fleet, channel, revision }: AskOfficerProps) {
  const chatDrafts = chatDraftsFor(useServices());
  const navigate = route.useNavigate();
  const { officer, officerNick: nick } = channel;

  if (!fleet.canMessage || fleet.chat === null || nick === null) return null;

  return (
    <Button
      variant="outline"
      className="max-md:h-11"
      onClick={() => {
        const key = chatDraftKey({ fleet, channel }, null);

        if (chatDrafts.get(key).text.trim() === "")
          chatDrafts.set(key, `${nick}, about revision ${revision}: `);

        chatDrafts.askFocus(key);
        void navigate({
          search: (previous) => ({ ...previous, tab: "messages" }),
        });
      }}
    >
      <Icon name="reply" />
      Ask {officer ?? nick}
    </Button>
  );
}
