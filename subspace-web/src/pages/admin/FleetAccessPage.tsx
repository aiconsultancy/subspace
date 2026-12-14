import { FormField } from "@/components/patterns/FormField.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { Button } from "@/components/ui/button.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";
import { FleetAccessSummary } from "./FleetAccessSummary.tsx";
import { FleetGrants } from "./FleetGrants.tsx";
import { useFleetAccess } from "./use-fleet-access.ts";

/** Shows effective fleet access and lets authorised people manage grants. */
export function FleetAccessPage() {
  const access = useFleetAccess();

  return (
    <>
      <PageHeader
        title="Fleet access"
        description="Check fleet permissions and manage grants."
        width="narrow"
        actions={
          <Button
            variant="outline"
            size="sm"
            disabled={access.refreshing}
            onClick={access.handleRefresh}
          >
            Refresh
          </Button>
        }
      />
      <div className="flex flex-col gap-3">
        {access.fleets?.length ? (
          <FormField id="fleet-access-fleet" label="Fleet" className="max-w-sm">
            <NativeSelect
              id="fleet-access-fleet"
              value={access.fleetId}
              onChange={(event) => {
                access.setSelected(event.target.value);
              }}
            >
              {access.fleets.map((fleet) => (
                <option key={fleet.id} value={fleet.id}>
                  {fleet.name}
                </option>
              ))}
            </NativeSelect>
          </FormField>
        ) : null}
        <RefreshNotice failed={access.failedRefresh} />
        {access.failure === null ? null : (
          <ProblemState
            error={access.failure}
            what="fleet access page"
            onRetry={access.handleRefresh}
          />
        )}
        {access.loading ? (
          <Skeleton variant="rows" count={4} label="Loading fleet access" />
        ) : null}
        {access.fleets?.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No fleets are available.
          </p>
        ) : null}
        {access.data === undefined ? null : (
          <FleetAccessSummary access={access.data} />
        )}
        {access.data?.canManage ? (
          <FleetGrants
            key={`${access.fleetId}:${access.subject ?? ""}`}
            access={access.data}
            fleetId={access.fleetId}
            selfId={access.selfId}
            initialSubject={access.subject}
            stale={access.accessStale}
          />
        ) : null}
      </div>
    </>
  );
}
