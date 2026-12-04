import { Callout } from "@/components/patterns/Callout.tsx";

import { PeopleTable } from "./PeopleTable.tsx";
import { RefreshNotice } from "./RefreshNotice.tsx";
import { inputClass, panelClass } from "./styles.ts";

import type { PeoplePageState } from "./use-people-page.ts";

/** The People panel: its count, the filter and the table. */
export function PeoplePanel({ page }: { readonly page: PeoplePageState }) {
  return (
    <>
      {page.served ? null : (
        <Callout tone="warning" role="note">
          <b>Initiative access isn’t available from this API yet.</b> The list
          shows who has signed in. Giving access needs an API with initiative
          rosters.
        </Callout>
      )}
      <section aria-labelledby="people-h" className={panelClass}>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 pt-4 pb-2 sm:px-5">
          <h2 id="people-h" className="text-heading font-semibold text-strong">
            People{" "}
            <span className="font-normal text-muted-foreground tabular-nums">
              {page.rows.length}
            </span>
          </h2>
          <input
            type="search"
            placeholder="Filter people"
            aria-label="Filter people"
            className={`${inputClass} max-w-60`}
            value={page.filter}
            onChange={(event) => {
              page.setFilter(event.target.value);
            }}
          />
        </div>
        <RefreshNotice failed={page.refreshFailed} />
        <PeopleTable
          people={page.shown}
          initiatives={page.initiatives}
          adminIds={page.adminIds}
          served={page.served}
          label="People table"
          onChange={page.handleChangeAccess}
        />
      </section>
    </>
  );
}
