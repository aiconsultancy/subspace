import { useId } from "react";

import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { useOwnDevices } from "@/integrations/pairing/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { DeviceRow } from "./DeviceRow.tsx";

/** The person's paired devices, this browser marked. */
export function DevicesSection() {
  const devices = useOwnDevices(true);
  const headingId = useId();

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <h3 id={headingId} className="font-semibold text-strong">
        Your devices
      </h3>
      {devices.isPending ? (
        <Skeleton variant="text" count={3} label="Loading your devices" />
      ) : null}
      {devices.isError && devices.data === undefined ? (
        <ProblemState
          error={toApiError(devices.error)}
          what="device list"
          level={3}
          onRetry={() => {
            void devices.refetch();
          }}
        />
      ) : null}
      {devices.data?.length === 0 ? (
        <p className="text-muted-foreground">No devices are paired yet.</p>
      ) : null}
      {devices.data && devices.data.length > 0 ? (
        <ul aria-label="Your devices">
          {devices.data.map((device) => (
            <DeviceRow key={device.id} device={device} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
