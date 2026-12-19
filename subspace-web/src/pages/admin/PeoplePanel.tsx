import { panelFrameClass } from "@/components/patterns/classes.ts";
import { Input } from "@/components/ui/input.tsx";

import { PeopleTable } from "./PeopleTable.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";

import type { PeoplePageState } from "./use-people-page.ts";

/** The People panel: its count, the filter and the table. */
export function PeoplePanel({ page }: { readonly page: PeoplePageState }) {
  return (
    <section aria-labelledby="people-h" className={panelFrameClass}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 pt-4 pb-2 sm:px-5">
        <h2 id="people-h" className="text-heading font-semibold text-strong">
          People{" "}
          <span className="font-normal text-muted-foreground tabular-nums">
            {page.rows.length}
          </span>
        </h2>
        <Input
          type="search"
          placeholder="Filter people"
          aria-label="Filter people"
          className="max-w-60"
          value={page.filter}
          onChange={(event) => {
            page.setFilter(event.target.value);
          }}
        />
      </div>
      <RefreshNotice failed={page.refreshFailed} />
      <PeopleTable
        people={page.shown}
        initiatives={page.initiativeIndex}
        adminIds={page.adminIds}
        readOnlyAdminIds={page.readOnlyAdminIds}
        label="People table"
        onChange={page.handleChangeAccess}
      />
    </section>
  );
}
