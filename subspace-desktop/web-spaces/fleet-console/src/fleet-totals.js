// Counts across every fleet this desktop reads: the Fleets tier's toolbar
// and the tab badge. Pure.

import { allCrew } from "./model.js";
import { fleetStatus } from "./scene/landscape.js";

/** Totals across fleets for the Fleets tier's toolbar. */
export function landscapeTotals(fleets) {
  const totals = { fleets: 0, answering: 0, shipsOnline: 0, shipsTotal: 0, busy: 0, people: 0 };
  for (const fleet of fleets) {
    totals.fleets += 1;
    const status = fleetStatus(fleet);
    const data = fleet.state.fleet;
    if (!data || status.bad) continue;
    totals.answering += 1;
    totals.shipsOnline += data.ships.filter((ship) => ship.available).length;
    totals.shipsTotal += data.ships.length;
    for (const ship of data.ships) {
      totals.busy += ship.crew?.busy ?? 0;
      totals.people += ship.crew?.people ?? 0;
    }
  }
  return totals;
}

/** The tab badge across fleets: uncertain crew, unavailable ships, and fleets that cannot be read. */
export function totalBadge(fleets) {
  let total = 0;
  for (const fleet of fleets) {
    if (fleetStatus(fleet).bad) {
      total += 1;
      continue;
    }
    const data = fleet.state.fleet;
    if (!data) continue;
    total += data.ships.filter((ship) => !ship.available).length;
    total += allCrew(data, fleet.state.ships).filter((entry) => entry.view.state === "uncertain").length;
  }
  return total > 0 ? String(Math.min(total, 9999)) : null;
}
