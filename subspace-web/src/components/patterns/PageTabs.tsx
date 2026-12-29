import { Link } from "@tanstack/react-router";

import { tabClass } from "./classes.ts";

import type { ReactNode } from "react";
import type { LinkProps } from "@tanstack/react-router";

export interface PageTab {
  readonly label: string;
  /** From `linkOptions`, which checks the address against its own search. */
  readonly link: LinkProps & Required<Pick<LinkProps, "to">>;
}

export interface PageTabsProps {
  /** The row's accessible name. */
  readonly label: string;
  readonly children?: ReactNode;
  readonly tabs: readonly PageTab[];
  /** The label of the tab to mark as this page. */
  readonly current: string | undefined;
  readonly disabled?: boolean;
}

/** One row of links between pages, drawn as tabs. */
export function PageTabs({
  label,
  tabs,
  current,
  children,
  disabled,
}: PageTabsProps) {
  return (
    <nav aria-label={label}>
      {children}
      <ul className="flex flex-wrap gap-1">
        {tabs.map(({ label: text, link: { to, params = {}, search = {} } }) => (
          <li key={text}>
            {disabled ? (
              <span className={tabClass(text === current)}>{text}</span>
            ) : (
              <Link
                to={to}
                params={params}
                search={search}
                activeOptions={{ exact: true }}
                aria-current={text === current ? "page" : undefined}
                className={tabClass(text === current)}
              >
                {text}
              </Link>
            )}
          </li>
        ))}
      </ul>
    </nav>
  );
}
