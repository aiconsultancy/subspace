import { Link } from "@tanstack/react-router";

import { tabClass } from "@/components/patterns/classes.ts";

export interface AdminTab {
  readonly to:
    | "/admin/access"
    | "/admin/document-types"
    | "/admin/fleet-access"
    | "/admin/fleet-activity"
    | "/admin/people";
  readonly label: string;
  /** The chosen fleet, kept between the fleet pages. */
  readonly fleet?: string | undefined;
}

export interface AdminTabRowProps {
  /** The row's accessible name. */
  readonly label: string;
  readonly tabs: readonly AdminTab[];
  readonly current: AdminTab["to"];
}

/** One row of links between administration pages, drawn as tabs. */
export function AdminTabRow({ label, tabs, current }: AdminTabRowProps) {
  return (
    <nav aria-label={label}>
      <ul className="flex flex-wrap gap-1">
        {tabs.map(({ to, label: text, fleet }) => (
          <li key={to}>
            <Link
              to={to}
              search={fleet === undefined ? {} : { fleet }}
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
