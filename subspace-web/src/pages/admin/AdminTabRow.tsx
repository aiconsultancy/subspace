import { Link } from "@tanstack/react-router";

import { tabClass } from "@/components/patterns/classes.ts";

import type { AdminPage } from "./admin-pages.ts";

export interface AdminTab {
  readonly to: AdminPage["to"];
  readonly label: string;
  /** The chosen fleet, kept between the fleet pages. */
  readonly fleet?: string | undefined;
  /** What Fleet activity opens on. */
  readonly outcome?: "failed";
}

export interface AdminTabRowProps {
  /** The row's accessible name. */
  readonly label: string;
  readonly tabs: readonly AdminTab[];
  /** The address of the tab to mark as this page. */
  readonly current: AdminTab["to"] | undefined;
}

/** One row of links between administration pages, drawn as tabs. */
export function AdminTabRow({ label, tabs, current }: AdminTabRowProps) {
  return (
    <nav aria-label={label}>
      <ul className="flex flex-wrap gap-1">
        {tabs.map(({ to, label: text, fleet, outcome }) => (
          <li key={to}>
            <Link
              to={to}
              search={{ fleet, outcome }}
              aria-current={to === current ? "page" : undefined}
              className={tabClass(to === current)}
            >
              {text}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
