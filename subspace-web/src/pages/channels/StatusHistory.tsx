import { useInfiniteQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { DateText } from "@/components/patterns/DateText.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { Button } from "@/components/ui/button.tsx";
import { RefText } from "@/components/content/RefText.tsx";
import { channelHistoryQuery } from "@/integrations/channels/queries.ts";

import { officerRank } from "./channels.ts";
import { StatusText } from "./StatusText.tsx";

import type { Channel } from "./channels.ts";

export interface StatusHistoryProps {
  readonly fleetId: string;
  readonly channel: Channel;
  /** The current revision; the history is every one before it. */
  readonly revision: number | null;
}

/** The channel's earlier statuses, newest first, a page at a time. */
export function StatusHistory({
  fleetId,
  channel,
  revision,
}: StatusHistoryProps) {
  const { api } = useServices();

  const history = useInfiniteQuery(
    channelHistoryQuery(api, fleetId, channel.shipId, revision),
  );

  if (history.isPending)
    return <Skeleton count={5} label="Loading status history…" />;

  if (history.data === undefined)
    return (
      <div className="flex flex-col items-start gap-3">
        <p role="alert">History unavailable.</p>
        <Button
          variant="outline"
          onClick={() => {
            void history.refetch();
          }}
        >
          Reload history
        </Button>
      </div>
    );

  const entries = history.data.pages.flatMap((page) => page.history);

  return (
    <>
      <RefreshNotice failed={history.isRefetchError} />
      {entries.length === 0 ? (
        <p>No earlier status available.</p>
      ) : (
        <ol aria-label="Earlier statuses">
          {entries.map((entry) => (
            <li
              key={entry.revision}
              className="flex flex-col gap-1.5 border-b border-line py-4 first:pt-0"
            >
              <p className="text-[13px] break-words text-muted-foreground">
                {entry.author} · {officerRank(channel)} ·{" "}
                <DateText value={entry.updatedAt} format="datetime" /> ·
                Revision {entry.revision}
                {entry.generated ? " · Generated" : ""}
              </p>
              {entry.headline === "" ? null : (
                <h3 className="text-[15px] font-semibold break-words text-strong">
                  <RefText text={entry.headline} />
                </h3>
              )}
              <StatusText text={entry.body} />
              <StatusText text={entry.nextStep} />
            </li>
          ))}
        </ol>
      )}
      {history.hasNextPage ? (
        <Button
          variant="ghost"
          className="mt-3 -ml-3 text-muted-foreground max-md:h-11"
          disabled={history.isFetchingNextPage}
          onClick={() => {
            void history.fetchNextPage();
          }}
        >
          Older revisions
        </Button>
      ) : null}
      {history.isFetchNextPageError ? (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          Older revisions did not load. Try again.
        </p>
      ) : null}
      <p className="pt-3.5 text-[13px] text-muted-foreground">
        Older revisions are kept for 30 days.
      </p>
    </>
  );
}
