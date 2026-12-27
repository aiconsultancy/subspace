import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { toApiError } from "@/lib/api/errors.ts";
import { activityRepository, repositoryLimit } from "./activity-repository.ts";
import { AdminHeader } from "./AdminHeader.tsx";
import { FleetSelect } from "./FleetSelect.tsx";
import { outcomes, useFleetActivity } from "./use-fleet-activity.ts";

const selectClass =
  "h-9 rounded-md border border-line bg-card px-2 text-sm focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring";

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
      {fleets.data?.length ? (
        <form
          className="mb-4 flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const value = new FormData(event.currentTarget).get("repository");

            if (typeof value === "string")
              update({ repository: activityRepository(value) });
          }}
        >
          <label
            htmlFor="fleet-activity-fleet"
            className="flex flex-col gap-1 text-sm"
          >
            Fleet
            <FleetSelect
              id="fleet-activity-fleet"
              className={selectClass}
              onSelect={handleSelectFleet}
              fleetId={fleetId}
              fleets={fleets.data}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            Event type
            <select
              className={selectClass}
              value={filters.kind ?? ""}
              onChange={(event) => {
                update({ kind: event.target.value || undefined });
              }}
            >
              <option value="">All types</option>
              <option value="repository.checkout">Repository checkout</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm">
            Outcome
            <select
              className={selectClass}
              value={filters.outcome ?? ""}
              onChange={(event) => {
                update({ outcome: event.target.value || undefined });
              }}
            >
              <option value="">All outcomes</option>
              {Object.entries(outcomes).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label
            htmlFor="fleet-activity-repository"
            className="flex flex-col gap-1 text-sm"
          >
            Repository
            <Input
              id="fleet-activity-repository"
              placeholder="owner/repo"
              maxLength={repositoryLimit}
              key={filters.subject ?? ""}
              name="repository"
              defaultValue={filters.subject ?? ""}
            />
          </label>
          <Button type="submit" variant="outline">
            Apply
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={(event) => {
              // A draft alone does not change the applied repository or remount the input.
              event.currentTarget.form?.reset();
              update({
                kind: undefined,
                outcome: undefined,
                repository: undefined,
              });
            }}
          >
            Clear filters
          </Button>
        </form>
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
          No activity matches these filters.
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
          className="mt-3 aria-disabled:opacity-50"
          variant="outline"
          aria-disabled={activity.isFetching}
          onClick={(event) => {
            loadOlder(event.currentTarget);
          }}
        >
          Load older activity
        </Button>
      ) : null}
    </>
  );
}
