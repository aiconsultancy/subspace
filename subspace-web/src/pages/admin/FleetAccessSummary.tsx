import { Panel } from "@/components/patterns/Panel.tsx";

import { fleetRoleLabels } from "./fleet-access.ts";

import type { FleetAccess } from "@/integrations/fleets/types.ts";

const granted = (enabled: boolean) => (enabled ? "Granted" : "No grant");

/** The signed-in person’s permissions and the services configured on this fleet. */
export function FleetAccessSummary({
  access,
}: {
  readonly access: FleetAccess;
}) {
  const { role, services, pairing, providers, canManage } = access;

  const configured = [
    services.stargate && "Stargate",
    services.agentsview && "AgentsView",
    services.officerCode && "OfficerCode",
    services.pairing && "Pairing",
    services.providers && "Provider management",
  ].filter(Boolean);

  return (
    <>
      <p className="text-sm text-muted-foreground">
        Configured services: {configured.join(" · ") || "none"}
      </p>
      <Panel title="Your effective access" headingLevel={2}>
        <p className="text-sm font-medium text-strong">
          {role === null ? "No fleet access" : fleetRoleLabels[role]}
        </p>
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
          <li>Fleet read access · {granted(role !== null)}</li>
          <li>OfficerCode · {granted(access.officerCode)}</li>
          <li>Manage grants · {granted(canManage)}</li>
          <li>Pairing · {granted(pairing)}</li>
          <li>Provider management · {granted(providers)}</li>
        </ul>
      </Panel>
    </>
  );
}
