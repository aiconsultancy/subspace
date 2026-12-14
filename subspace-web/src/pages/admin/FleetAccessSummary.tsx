import { Panel } from "@/components/patterns/Panel.tsx";

import { fleetRoleLabels, hasOfficerCode } from "./fleet-access.ts";

import type { FleetAccess } from "@/integrations/fleets/types.ts";

const available = (enabled: boolean) => (enabled ? "Available" : "Unavailable");

const granted = (enabled: boolean) => (enabled ? "Granted" : "No grant");

/** The signed-in person’s permissions and the services configured on this fleet. */
export function FleetAccessSummary({
  access,
}: {
  readonly access: FleetAccess;
}) {
  const { role, services, pairing, providers, canManage } = access;

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Panel title="Your effective access" headingLevel={2}>
        <p className="text-sm font-medium text-strong">
          {role === null ? "No fleet access" : fleetRoleLabels[role]}
        </p>
        <ul className="space-y-1 text-sm text-muted-foreground">
          <li>Fleet read access · {granted(role !== null)}</li>
          <li>OfficerCode · {granted(hasOfficerCode(role))}</li>
          <li>Manage grants · {granted(canManage)}</li>
          <li>Pairing · {granted(pairing)}</li>
          <li>Provider management · {granted(providers)}</li>
        </ul>
      </Panel>
      <Panel title="Fleet services" headingLevel={2}>
        <ul className="space-y-1 text-sm text-muted-foreground">
          <li>Stargate · {available(Boolean(services.stargate))}</li>
          <li>AgentsView · {available(Boolean(services.agentsview))}</li>
          <li>OfficerCode · {available(services.officerCode)}</li>
          <li>Pairing · {available(services.pairing)}</li>
          <li>Provider management · {available(services.providers)}</li>
        </ul>
      </Panel>
    </div>
  );
}
