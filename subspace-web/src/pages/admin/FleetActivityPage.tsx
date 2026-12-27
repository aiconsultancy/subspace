import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { Button } from "@/components/ui/button.tsx";
import { toApiError } from "@/lib/api/errors.ts";
import { AdminHeader } from "./AdminHeader.tsx";
import { FleetActivityFilters } from "./FleetActivityFilters.tsx";
import { FleetSelect } from "./FleetSelect.tsx";
import { outcomes, useFleetActivity } from "./use-fleet-activity.ts";

const eventTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

/** A filterable fleet maintenance and audit timeline for organisation administrators. */
export function FleetActivityPage() {
  const {
    fleets,
    fleetId,
    handleSelectFleet,
    activity,
    filters,
    update,
    rows,
    list,
    loadOlder,
    problem,
    refresh,
  } = useFleetActivity();

  const onlyFailed =
    filters.outcome === "failed" && Object.keys(filters).length === 1;

  return (
    <>
      <AdminHeader
        current="/admin/fleet-activity"
        title="Fleet activity"
        description="Repository checkouts and other events on a fleet."
        actions={
          <Button
            size="sm"
            variant="outline"
            disabled={fleets.isFetching || activity.isFetching}
            onClick={refresh}
          >
            Refresh
          </Button>
        }
      />
      <div className="flex flex-col gap-3">
        {fleets.data?.length ? (
          <div className="@container">
            <div className="flex flex-wrap items-end gap-3">
              {/* As wide as on Fleet access, or what Outcome leaves of a line. */}
              <div className="max-w-sm min-w-0 grow @min-filters:basis-sm">
                <FleetSelect
                  onSelect={handleSelectFleet}
                  fleetId={fleetId}
                  fleets={fleets.data}
                />
              </div>
              <FleetActivityFilters filters={filters} update={update} />
            </div>
          </div>
        ) : null}
        <RefreshNotice
          failed={
            (activity.isError && activity.data !== undefined) ||
            (fleets.isError && fleets.data !== undefined)
          }
        />
        {problem ? (
          <ProblemState
            error={toApiError(problem)}
            what="fleet activity"
            onRetry={refresh}
          />
        ) : null}
        {fleets.isPending || (fleetId !== "" && activity.isPending) ? (
          <Skeleton variant="rows" count={5} label="Loading fleet activity" />
        ) : null}
        {fleets.data?.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No fleets are registered.
          </p>
        ) : null}
        {activity.data && rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {onlyFailed
              ? "No failed activity."
              : "No activity matches these filters."}
          </p>
        ) : null}
        {rows.length > 0 ? (
          <ol
            ref={list}
            aria-label="Fleet events"
            className="divide-y divide-line border-y border-line"
          >
            {rows.map((entry) => (
              <li
                key={entry.id}
                tabIndex={-1}
                className="grid gap-1 py-3 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring sm:grid-cols-[minmax(0,1fr)_auto] sm:gap-4"
              >
                <div className="min-w-0 space-y-0.5">
                  <p className="text-sm font-medium text-strong">
                    {outcomes[entry.outcome]} ·{" "}
                    {entry.kind === "repository.checkout"
                      ? "Repository checkout"
                      : entry.kind}
                  </p>
                  <p className="text-sm break-words">{entry.summary}</p>
                  {entry.subject ? (
                    <p className="text-xs break-words text-muted-foreground">
                      {entry.subject}
                    </p>
                  ) : null}
                </div>
                <div className="min-w-0 text-xs break-words text-muted-foreground sm:text-right">
                  <time dateTime={entry.occurredAt}>
                    {eventTime.format(new Date(entry.occurredAt))}
                  </time>
                  <p>{entry.actorName ?? entry.actorId}</p>
                </div>
              </li>
            ))}
          </ol>
        ) : null}
        {activity.hasNextPage ? (
          <Button
            className="self-start aria-disabled:opacity-50"
            variant="outline"
            aria-disabled={activity.isFetching}
            onClick={(event) => {
              loadOlder(event.currentTarget);
            }}
          >
            Load older activity
          </Button>
        ) : null}
      </div>
    </>
  );
}
