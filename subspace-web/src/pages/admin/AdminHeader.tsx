import { linkOptions, useSearch } from "@tanstack/react-router";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { PageTabs } from "@/components/patterns/PageTabs.tsx";
import { useIdentity } from "@/integrations/identity/queries.ts";

import { adminPages } from "./admin-pages.ts";

import type { PageHeaderProps } from "@/components/patterns/PageHeader.tsx";
import type { AdminPage } from "./admin-pages.ts";

export interface AdminHeaderProps extends Omit<
  PageHeaderProps,
  "tabs" | "width"
> {
  /** The page this header is on, by its title in the list of pages. */
  readonly title: AdminPage["title"];
  /** Every page has one: without it the bar is shorter and the tabs move up. */
  readonly description: string;
}

/**
 * An administration page's header, with tabs that link to the others and,
 * under Fleets, between the fleet pages, which keep the chosen fleet.
 */
export function AdminHeader({ title, description, actions }: AdminHeaderProps) {
  const { me } = useIdentity();
  const { fleet } = useSearch({ strict: false });

  const pages = adminPages(me).map((page) => ({
    label: page.title,
    tab: page.tab,
    link: linkOptions({
      to: page.to,
      search: {
        fleet: page.tab === "Fleets" ? fleet : undefined,
        outcome: "outcome" in page ? page.outcome : undefined,
      },
    }),
  }));

  const current = pages.find(({ label }) => label === title);
  const siblings = pages.filter(({ tab }) => tab === current?.tab);

  // A tab opens the first of its pages.
  const tabs = pages.filter(({ tab }, index) => pages[index - 1]?.tab !== tab);

  return (
    <PageHeader
      title={title}
      description={description}
      actions={actions}
      width="narrow"
      tabs={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <PageTabs
            label="Admin"
            tabs={tabs.map(({ tab, link }) => ({ label: tab, link }))}
            current={current?.tab}
          />
          {current && siblings.length > 1 ? (
            <PageTabs
              label={current.tab}
              tabs={siblings}
              current={current.label}
            />
          ) : null}
        </div>
      }
    />
  );
}
