import { useAllChats } from "@/integrations/chat/use-chats.ts";

import { CommsGap } from "./CommsGap.tsx";
import { fleetComms } from "./fleet-comms.ts";
import { ConnectionNotice } from "./messages/ConnectionNotice.tsx";
import { RequestsState } from "./RequestsState.tsx";
import { openViews } from "./use-comms.ts";

import type { FleetStatuses } from "@/integrations/channels/queries.ts";
import type { FleetChannels } from "./channels.ts";

export interface CommsStateProps {
  readonly fleets: readonly FleetChannels[];
  /** The fleets' requests as last read; none when they are not shown. */
  readonly reads: readonly FleetStatuses[];
  /** There is no row to show. */
  readonly empty: boolean;
  /** Has the page take the focus from a notice that goes. */
  readonly onLeave: () => void;
}

/** What Comms cannot show, fleet by fleet. It says that there is nothing only when it knows. */
export function CommsState({ fleets, reads, empty, onLeave }: CommsStateProps) {
  const chats = useAllChats();

  const known = fleets.map((fleet) => {
    const chat = chats.get(fleet.id);
    const views = openViews(chats, [fleet]).map(({ view }) => view);

    return {
      fleet,
      chat,
      comms:
        fleet.chat === null
          ? null
          : fleetComms(chat?.getStatus() ?? null, views),
    };
  });

  const complete =
    reads.every(({ items }) => items !== undefined) &&
    known.every(({ comms }) => comms === "ready" || comms === null);

  return (
    <>
      {known.map(({ fleet, chat }) =>
        chat === null ? null : (
          <ConnectionNotice
            key={fleet.id}
            fleetName={fleet.name}
            chat={chat}
            onLeave={onLeave}
          />
        ),
      )}
      <div className="px-4 md:px-5">
        <RequestsState reads={reads} />
        {known.map(({ fleet, comms }) => (
          <CommsGap key={fleet.id} fleetName={fleet.name} comms={comms} />
        ))}
        {empty && complete ? (
          <p className="py-8 text-muted-foreground">Nothing here.</p>
        ) : null}
      </div>
    </>
  );
}
