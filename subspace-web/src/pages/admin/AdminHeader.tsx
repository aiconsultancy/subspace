import { useSearch } from "@tanstack/react-router";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { supportsFleetAccess } from "@/integrations/fleets/support.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";

import { AdminTabRow } from "./AdminTabRow.tsx";

import type { PageHeaderProps } from "@/components/patterns/PageHeader.tsx";
import type { AdminTab } from "./AdminTabRow.tsx";

export interface AdminHeaderProps extends Omit<PageHeaderProps, "width"> {
  /** The page this header is on. */
  readonly current: AdminTab["to"];
}

/**
 * An administration page's header, then links to the others and, under
 * Fleets, between the fleet pages. The links are the pages this person can
 * open: without being an administrator, only Fleets. The routes and the API
 * decide access. Every page has the same width, so the tabs stay in place.
 */
export function AdminHeader({
  current,
  title,
  description,
  actions,
}: AdminHeaderProps) {
  const { me } = useIdentity();
  const { fleet } = useSearch({ strict: false });
  const fleets: AdminTab[] = [];

  if (supportsFleetAccess(me))
    fleets.push({
      to: "/admin/fleet-access",
      label: "Fleet access",
      search: { fleet },
    });

  // Failures first: the page says so, and how to see the rest.
  if (me.isAdmin)
    fleets.push({
      to: "/admin/fleet-activity",
      label: "Fleet activity",
      search: { fleet, outcome: "failed" },
    });

  const [firstFleet] = fleets;
  const inFleets = fleets.some(({ to }) => to === current);

  const fleetsTab: AdminTab[] =
    firstFleet === undefined ? [] : [{ to: firstFleet.to, label: "Fleets" }];

  const tabs: AdminTab[] = me.isAdmin
    ? [
        { to: "/admin/people", label: "People" },
        { to: "/admin/access", label: "Initiatives" },
        ...fleetsTab,
        { to: "/admin/document-types", label: "Organisation" },
      ]
    : fleetsTab;

  return (
    <>
      <PageHeader
        title={title}
        description={description}
        actions={actions}
        width="narrow"
      />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <AdminTabRow
          label="Admin"
          tabs={tabs}
          current={inFleets && firstFleet ? firstFleet.to : current}
        />
        {inFleets && fleets.length > 1 ? (
          <AdminTabRow label="Fleets" tabs={fleets} current={current} />
        ) : null}
      </div>
    </>
  );
}
