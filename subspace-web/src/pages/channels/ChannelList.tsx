import { Link, useNavigate } from "@tanstack/react-router";
import { cn } from "cn";

import { Icon } from "@/components/patterns/Icon.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";

import { FleetGroup } from "./FleetGroup.tsx";
import { listCaptionClass, listRowClass } from "./list-row.ts";
import { RequestCount } from "./RequestCount.tsx";
import { openRequests } from "./requests.ts";
import { useChannels } from "./use-channels.ts";

/** Every channel the person can open, by fleet, with what each needs from them. */
export function ChannelList({ className }: { readonly className?: string }) {
  const { listed = [], filters, filter, statuses } = useChannels();
  const navigate = useNavigate();

  const requests = listed.flatMap((fleet) =>
    openRequests(statuses.get(fleet.id)?.items ?? []),
  );

  return (
    <nav
      aria-label="Channels"
      className={cn(
        "flex min-h-0 flex-col gap-0.5 overflow-y-auto border-line px-2 py-3 max-md:px-3 md:border-r",
        className,
      )}
    >
      {filters.length === 0 ? null : (
        <>
          <label
            htmlFor="channels-initiative"
            className={cn(listCaptionClass, "px-2 pb-1")}
          >
            Initiative
          </label>
          <NativeSelect
            id="channels-initiative"
            value={filter?.id ?? ""}
            onChange={(event) => {
              void navigate({
                to: ".",
                search: (previous) => ({
                  ...previous,
                  initiative: event.target.value || undefined,
                }),
                replace: true,
              });
            }}
            className="mb-2 w-full max-md:h-11"
          >
            <option value="">All initiatives</option>
            {filters.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </NativeSelect>
        </>
      )}
      <Link
        to="/channels/comms"
        activeOptions={{ includeSearch: false }}
        className={listRowClass}
      >
        <Icon name="inbox" className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">Comms</span>
        <RequestCount count={requests.length} />
      </Link>
      {listed.map((fleet) => (
        <FleetGroup
          key={fleet.id}
          fleet={fleet}
          statuses={statuses.get(fleet.id)?.items}
        />
      ))}
    </nav>
  );
}
